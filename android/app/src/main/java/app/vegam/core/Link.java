package app.vegam.core;

import org.json.JSONObject;

import java.io.DataInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.Socket;
import java.net.SocketTimeoutException;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.security.KeyFactory;
import java.security.KeyPair;
import java.security.KeyPairGenerator;
import java.security.MessageDigest;
import java.security.PublicKey;
import java.security.SecureRandom;
import java.security.spec.ECGenParameterSpec;
import java.security.spec.X509EncodedKeySpec;
import java.util.Arrays;
import java.util.Base64;
import java.util.Locale;

import javax.crypto.Cipher;
import javax.crypto.KeyAgreement;
import javax.crypto.Mac;
import javax.crypto.spec.GCMParameterSpec;
import javax.crypto.spec.SecretKeySpec;

/** One encrypted connection. Wire format is shared with desktop/engine.js. */
final class Link {
    static final int CHUNK = 1024 * 1024;
    static final int MAX_FRAME = 8 * 1024 * 1024;
    static final int HANDSHAKE_MS = 10000;

    // Fixed DER header that turns a raw 65-byte P-256 point into a standard public key.
    private static final byte[] SPKI = {0x30, 0x59, 0x30, 0x13, 0x06, 0x07, 0x2a, (byte) 0x86, 0x48, (byte) 0xce,
            0x3d, 0x02, 0x01, 0x06, 0x08, 0x2a, (byte) 0x86, 0x48, (byte) 0xce, 0x3d, 0x03, 0x01, 0x07, 0x03, 0x42, 0x00};

    final Socket sock;
    private final InputStream in;
    private final DataInputStream din;
    private final OutputStream out;
    private SecretKeySpec txKey, rxKey;
    private long txN, rxN;
    private final Cipher tx, rx;
    private byte[] txBuf = new byte[0], rxBuf = new byte[0], rxPlain = new byte[0];

    /** Fingerprint of this handshake, and the key that lets this transfer continue on a later connection. */
    byte[] th, resumeKey, pairKey;
    static final int PROTO = 2;

    /** Last received message: type, and body at data[1..len). */
    int type, len;
    byte[] data;

    Link(Socket s) throws Exception {
        sock = s;
        s.setTcpNoDelay(true);
        in = s.getInputStream();
        din = new DataInputStream(in);
        out = s.getOutputStream();
        tx = Cipher.getInstance("AES/GCM/NoPadding");
        rx = Cipher.getInstance("AES/GCM/NoPadding");
    }

    private byte[] readRaw(int ms, int max) throws IOException {
        sock.setSoTimeout(ms);
        int n = din.readInt();
        if (n < 0 || n > max) throw new IOException("Unexpected data from the other device");
        byte[] b = new byte[n];
        din.readFully(b);
        return b;
    }

    private void writeRaw(byte[] b) throws IOException {
        out.write(ByteBuffer.allocate(4 + b.length).putInt(b.length).put(b).array());
    }

    private static GCMParameterSpec nonce(long n) {
        return new GCMParameterSpec(128, ByteBuffer.allocate(12).putInt(0).putLong(n).array());
    }

    /** Sends src[0..n); src[0] must be the message type. */
    void send(byte[] src, int n) throws Exception {
        if (txBuf.length < n + 20) txBuf = new byte[n + 20];
        tx.init(Cipher.ENCRYPT_MODE, txKey, nonce(txN++));
        int c = tx.doFinal(src, 0, n, txBuf, 4);
        ByteBuffer.wrap(txBuf).putInt(c);
        out.write(txBuf, 0, c + 4);
    }

    void sendJson(JSONObject o) throws Exception {
        byte[] j = o.toString().getBytes(StandardCharsets.UTF_8);
        byte[] b = new byte[j.length + 1];
        System.arraycopy(j, 0, b, 1, j.length);
        send(b, b.length);
    }

    void recv(int ms) throws Exception {
        sock.setSoTimeout(ms);
        int n = din.readInt();
        if (n < 17 || n > MAX_FRAME) throw new IOException("Unexpected data from the other device");
        if (rxBuf.length < n) { rxBuf = new byte[n]; rxPlain = new byte[n + 16]; }
        din.readFully(rxBuf, 0, n);
        rx.init(Cipher.DECRYPT_MODE, rxKey, nonce(rxN++));
        len = rx.doFinal(rxBuf, 0, n, rxPlain, 0);
        data = rxPlain;
        type = data[0];
    }

    JSONObject recvJson(int ms) throws Exception {
        recv(ms);
        if (type != 0) throw new IOException("Unexpected data from the other device");
        return new JSONObject(new String(data, 1, len - 1, StandardCharsets.UTF_8));
    }

    /** True once the other side has hung up. Only for moments when no data is expected. */
    boolean goneWithin(int ms) throws IOException {
        sock.setSoTimeout(ms);
        try { in.read(); return true; } catch (SocketTimeoutException e) { return false; }
    }

    void close() { try { sock.close(); } catch (IOException ignored) { } }

    // ---- handshake: see the note in engine.js on why the sender commits first ----

    static byte[] sha(byte[]... parts) throws Exception {
        MessageDigest d = MessageDigest.getInstance("SHA-256");
        for (byte[] p : parts) d.update(p);
        return d.digest();
    }

    static byte[] hmac(byte[] key, byte[] msg) throws Exception {
        Mac m = Mac.getInstance("HmacSHA256");
        m.init(new SecretKeySpec(key, "HmacSHA256"));
        return m.doFinal(msg);
    }

    private static KeyPair newKey() throws Exception {
        KeyPairGenerator g = KeyPairGenerator.getInstance("EC");
        g.initialize(new ECGenParameterSpec("secp256r1"));
        return g.generateKeyPair();
    }

    private static byte[] point(KeyPair k) {
        byte[] e = k.getPublic().getEncoded();
        return Arrays.copyOfRange(e, e.length - 65, e.length);
    }

    private static byte[] shared(KeyPair mine, byte[] theirs) throws Exception {
        byte[] der = ByteBuffer.allocate(SPKI.length + 65).put(SPKI).put(theirs).array();
        PublicKey pk = KeyFactory.getInstance("EC").generatePublic(new X509EncodedKeySpec(der));
        KeyAgreement a = KeyAgreement.getInstance("ECDH");
        a.init(mine.getPrivate());
        a.doPhase(pk, true);
        return a.generateSecret();
    }

    private String derive(boolean sender, byte[] secret, byte[] commit, byte[] pubR, byte[] nR, byte[] pubS, byte[] nS) throws Exception {
        th = sha(commit, pubR, nR, pubS, nS);
        byte[] prk = hmac(th, secret);
        resumeKey = hmac(prk, "resume".getBytes(StandardCharsets.US_ASCII));
        pairKey = hmac(prk, "pair".getBytes(StandardCharsets.US_ASCII));
        SecretKeySpec s2r = new SecretKeySpec(hmac(prk, "s2r".getBytes(StandardCharsets.US_ASCII)), "AES");
        SecretKeySpec r2s = new SecretKeySpec(hmac(prk, "r2s".getBytes(StandardCharsets.US_ASCII)), "AES");
        txKey = sender ? s2r : r2s;
        rxKey = sender ? r2s : s2r;
        long n = ByteBuffer.wrap(hmac(prk, "sas".getBytes(StandardCharsets.US_ASCII))).getInt() & 0xffffffffL;
        return String.format(Locale.ROOT, "%06d", n % 1000000);
    }

    /** Proof that this side knows a key, tied to this one connection. */
    String tag(byte[] key, String label) throws Exception {
        byte[] l = label.getBytes(StandardCharsets.US_ASCII);
        return b64(hmac(key, ByteBuffer.allocate(l.length + th.length).put(l).put(th).array()));
    }

    static boolean same(String a, String b) {
        return MessageDigest.isEqual(a.getBytes(StandardCharsets.UTF_8), b.getBytes(StandardCharsets.UTF_8));
    }

    boolean ready() { return txKey != null; }

    static String b64(byte[] b) { return Base64.getEncoder().encodeToString(b); }

    private static JSONObject keyMsg(byte[] pub, byte[] nonce) throws Exception {
        return new JSONObject().put("pub", b64(pub)).put("nonce", b64(nonce));
    }

    void writeJsonRaw(JSONObject o) throws IOException { writeRaw(o.toString().getBytes(StandardCharsets.UTF_8)); }

    JSONObject readJsonRaw() throws Exception {
        return new JSONObject(new String(readRaw(HANDSHAKE_MS, 4096), StandardCharsets.UTF_8));
    }

    private static byte[] field(JSONObject o, String k, int size) throws Exception {
        byte[] b = Base64.getDecoder().decode(o.getString(k));
        if (b.length != size) throw new IOException("Unexpected data from the other device");
        return b;
    }

    private static byte[] random32() {
        byte[] b = new byte[32];
        new SecureRandom().nextBytes(b);
        return b;
    }

    String handshakeSender(String id) throws Exception {
        KeyPair k = newKey();
        byte[] pub = point(k), nonce = random32(), commit = sha(pub, nonce);
        writeJsonRaw(new JSONObject().put("app", "vegam").put("v", PROTO).put("id", id).put("commit", b64(commit)));
        JSONObject r = readJsonRaw();
        byte[] rp = field(r, "pub", 65), rn = field(r, "nonce", 32);
        writeJsonRaw(keyMsg(pub, nonce));
        return derive(true, shared(k, rp), commit, rp, rn, pub, nonce);
    }

    String handshakeReceiver(JSONObject h) throws Exception {
        if (!"vegam".equals(h.optString("app")) || h.optInt("v") != PROTO || h.optString("id").isEmpty()) throw new IOException("The other device has a different version of Vegam");
        byte[] commit = field(h, "commit", 32);
        KeyPair k = newKey();
        byte[] pub = point(k), nonce = random32();
        writeJsonRaw(keyMsg(pub, nonce));
        JSONObject s = readJsonRaw();
        byte[] sp = field(s, "pub", 65), sn = field(s, "nonce", 32);
        if (!MessageDigest.isEqual(sha(sp, sn), commit)) throw new IOException("Security check failed");
        return derive(false, shared(k, sp), commit, pub, nonce, sp, sn);
    }
}
