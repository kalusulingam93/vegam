package app.vegam.core;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.EOFException;
import java.io.FileNotFoundException;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.DatagramPacket;
import java.net.DatagramSocket;
import java.net.Inet4Address;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.InterfaceAddress;
import java.net.NetworkInterface;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.SocketException;
import java.net.SocketTimeoutException;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Base64;
import java.util.Collections;
import java.util.List;
import java.util.Map;
import java.util.TreeMap;
import java.util.Set;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.concurrent.atomic.AtomicInteger;

/** Transfer engine with no Android code in it, so it can be tested on a computer. Twin of desktop/engine.js. */
public final class Engine {
    public static final int UDP_PORT = 47800, TCP_PORT = 47801;
    private static final int MAX_FILES = 20000, DECISION_MS = 150000, IDLE_MS = 15000, PEER_TTL = 10000;
    /** Free space always left on this phone. */
    private static final long SPARE = 50_000_000L;
    /** How long a cut transfer keeps trying to reconnect by itself. */
    private static final int RETRY_MS = 120000;
    /** How long unfinished files are kept for a later try. */
    private static final long KEEP_MS = 3L * 24 * 3600 * 1000;

    public interface Source {
        String name();
        long size();
        long modified();
        InputStream open() throws Exception;
    }

    public interface Sink {
        OutputStream out();
        /** Names the unfinished file so it can be reopened later, even after a restart. */
        String token();
        void commit() throws Exception;
    }

    public interface Host {
        /** parts is a cleaned relative path; the host must never overwrite an existing file. */
        Sink create(String[] parts, long size) throws Exception;
        /** Opens an unfinished file to add to its end. */
        Sink reopen(String token) throws Exception;
        /** Bytes in an unfinished file, or -1 if it is gone. */
        long partSize(String token);
        void discard(String token);
        /** A folder name like this one that is not used yet. */
        String freeFolder(String name);
        String loadJournal();
        void saveJournal(String json);
        /** Trusted devices. */
        String loadPairs();
        void savePairs(String json);
        long freeSpace();
        void onState();
        void onOffer(String peer, int files);
        void onReceived(String peer, int files, boolean ok);
    }

    private static final class Peer {
        String id, name, os;
        List<String> addrs;
        int port;
        long seen;
        boolean old;
    }

    private static final class Transfer {
        String id, dir, peer, status = "connecting", code = "", current = "", error = "";
        long bytes, total, t0, tMark, bMark, moved, last = Long.MAX_VALUE;
        double secs;
        List<? extends Source> src;
        List<String> addrs;
        String peerId;
        int port;
        byte[] key;
        Session session;
        int files, fileIndex;
        double speed, max;
        long wMark, wBytes;
        volatile Link link;
        /** confirm: this person still has to compare the codes. talk: the other side is already listening for files. */
        boolean trusted, confirm, warn, yes, talk;

        boolean finished() {
            return status.equals("done") || status.equals("failed") || status.equals("declined") || status.equals("cancelled");
        }
    }

    /** An incoming transfer the person accepted, remembered so a cut one can continue without asking again. */
    private static final class Session {
        String batch, status = "live";
        Transfer t;
        Link link;
        byte[] key;
        boolean busy;
        long expires;
    }

    /** A failure of the connection rather than of a file, so worth trying again. */
    private static final class NetException extends IOException {
        private static final long serialVersionUID = 1;
        NetException(String m) { super(m); }
    }

    private static final class Offer {
        final CountDownLatch latch = new CountDownLatch(1);
        volatile boolean yes;
        JSONObject view;
    }

    private final String id, osName;
    private volatile String name;
    private final Host host;
    private final Map<String, Peer> peers = new TreeMap<>();
    private final List<Transfer> transfers = new ArrayList<>();
    /** Waiting for the person here, first one shown. */
    private final List<Offer> offers = new ArrayList<>();
    /** Trusted devices: id -> {key, name, os}. Guarded by this. */
    private JSONObject pairs = new JSONObject();
    private final AtomicInteger opening = new AtomicInteger();
    private final List<Session> sessions = new ArrayList<>();
    /** Unfinished incoming transfers by batch: {i, part, tops, ts}. Guarded by this. */
    private JSONObject journal = new JSONObject();
    private long journalSaved;
    private int seq;
    private String notice = "";
    private volatile boolean running;
    private ServerSocket server;
    private volatile DatagramSocket udp;
    private int port;
    /** Connections we asked other devices to open to us, by token. */
    private final Map<String, CompletableFuture<Link>> calls = new ConcurrentHashMap<>();
    private final Set<String> answered = ConcurrentHashMap.newKeySet();
    private final ExecutorService pool = Executors.newCachedThreadPool();

    public Engine(String id, String name, String osName, Host host) {
        this.id = id; this.name = name; this.osName = osName; this.host = host;
    }

    public void setName(String n) { name = n; host.onState(); }

    /** Opens the ports. Call from a background thread. */
    public void start() throws IOException {
        running = true;
        loadJournal();
        synchronized (this) { try { pairs = new JSONObject(host.loadPairs()); } catch (Exception e) { pairs = new JSONObject(); } }
        server = new ServerSocket();
        server.setReuseAddress(true);
        try {
            server.bind(new InetSocketAddress("0.0.0.0", TCP_PORT));
        } catch (IOException e) {
            server = new ServerSocket(0);
        }
        port = server.getLocalPort();
        pool.execute(this::acceptLoop);
        try {
            openUdp();
            pool.execute(this::announceLoop);
        } catch (SocketException e) {
            notice = "Automatic search is blocked on this phone. Use “Add by address”.";
        }
        host.onState();
    }

    private void openUdp() throws SocketException {
        DatagramSocket s = new DatagramSocket(null);
        s.setReuseAddress(true);
        s.setBroadcast(true);
        s.bind(new InetSocketAddress(UDP_PORT));
        udp = s;
        pool.execute(() -> listenLoop(s));
    }

    /** The phone moved to another network: forget who was there and search again on the new one. */
    public void moved() {
        if (!running) return;
        try {
            pool.execute(() -> {
                synchronized (this) {
                    if (!running) return;
                    peers.clear();
                    DatagramSocket old = udp;
                    if (old != null) old.close();
                    try { openUdp(); } catch (SocketException ignored) { }
                }
                broadcast("here");
                host.onState();
            });
        } catch (java.util.concurrent.RejectedExecutionException ignored) { }
    }

    public synchronized boolean alone() { return peers.isEmpty(); }

    public void stop() {
        if (!running) return;
        running = false;
        List<String> ids = new ArrayList<>();
        synchronized (this) {
            for (Transfer t : transfers) if (t.dir.equals("send")) ids.add(t.id);
            for (Offer o : offers) o.latch.countDown();
        }
        for (String t : ids) cancel(t);
        List<Link> open = new ArrayList<>();
        synchronized (this) { for (Session x : sessions) if (x.link != null) open.add(x.link); }
        pool.execute(() -> {
            for (Link l : open) l.close();
            saveJournal(true);
            broadcast("bye");
            if (udp != null) udp.close();
            try { server.close(); } catch (IOException ignored) { }
            pool.shutdown();
        });
    }

    // ---- unfinished transfers ----

    private void loadJournal() {
        List<String> old = new ArrayList<>();
        synchronized (this) {
            try { journal = new JSONObject(host.loadJournal()); } catch (Exception e) { journal = new JSONObject(); }
            for (java.util.Iterator<String> i = journal.keys(); i.hasNext(); ) {
                String k = i.next();
                JSONObject j = journal.optJSONObject(k);
                if (j == null || System.currentTimeMillis() - j.optLong("ts") > KEEP_MS) old.add(k);
            }
        }
        for (String k : old) discard(k);
    }

    private void saveJournal(boolean now) {
        String text;
        synchronized (this) {
            long t = System.currentTimeMillis();
            if (!now && t - journalSaved < 1000) return;
            journalSaved = t;
            text = journal.toString();
        }
        host.saveJournal(text);
    }

    private void discard(String batch) {
        JSONObject j;
        synchronized (this) { j = (JSONObject) journal.remove(batch); }
        if (j == null) return;
        String part = j.optString("part");
        if (!part.isEmpty()) host.discard(part);
        saveJournal(true);
    }

    /** Where an unfinished transfer stopped, judged by what is really stored: {file index, offset, bytes in total}. */
    private long[] position(JSONObject j, JSONArray files) throws JSONException {
        int i = Math.min(j.optInt("i"), files.length());
        long off = 0, have = 0;
        String part = j.optString("part");
        if (!part.isEmpty()) {
            long z = host.partSize(part);
            if (z >= 0 && i < files.length() && z <= files.getJSONObject(i).getLong("size")) off = z;
            else {
                if (z >= 0) host.discard(part);
                synchronized (this) { j.put("part", ""); }
            }
        }
        for (int k = 0; k < i; k++) have += files.getJSONObject(k).getLong("size");
        synchronized (this) { j.put("done", have); }
        return new long[]{i, off, have + off};
    }

    /** Bytes of this batch already here from an earlier try. */
    private long stored(String batch) {
        JSONObject j;
        synchronized (this) { j = journal.optJSONObject(batch); }
        if (j == null) return 0;
        String part = j.optString("part");
        return j.optLong("done") + (part.isEmpty() ? 0 : Math.max(0, host.partSize(part)));
    }

    // ---- trusted devices ----

    private synchronized byte[] pairKey(String pid) {
        JSONObject p = pid == null ? null : pairs.optJSONObject(pid);
        return p == null ? null : Base64.getDecoder().decode(p.optString("key"));
    }

    private void trust(String pid, byte[] key, String peer, String os) throws JSONException {
        String text;
        synchronized (this) {
            pairs.put(pid, new JSONObject().put("key", Link.b64(key)).put("name", peer).put("os", os));
            text = pairs.toString();
        }
        host.savePairs(text);
        host.onState();
    }

    public void forget(String pid) {
        String text;
        synchronized (this) { pairs.remove(pid); text = pairs.toString(); }
        host.savePairs(text);
        host.onState();
    }

    /** The person sending has compared the codes. */
    public void confirm(String tid) {
        synchronized (this) {
            for (Transfer t : transfers) if (t.id.equals(tid) && t.confirm) { t.confirm = false; t.yes = true; }
            notifyAll();
        }
        host.onState();
    }

    /** One field of a Wi-Fi QR code such as WIFI:T:WPA;S:name;P:password;; or null. */
    public static String wifiField(String code, char field) {
        if (code == null || !code.startsWith("WIFI:")) return null;
        StringBuilder b = new StringBuilder();
        boolean start = true, mine = false;
        for (int i = 5; i < code.length(); i++) {
            char ch = code.charAt(i);
            if (start) {
                if (ch == ';') return null;
                mine = ch == field && i + 1 < code.length() && code.charAt(i + 1) == ':';
                int colon = code.indexOf(':', i);
                if (colon < 0) return null;
                i = colon; start = false;
            } else if (ch == ';') {
                if (mine) return b.toString();
                start = true;
            } else {
                if (ch == '\\' && i + 1 < code.length()) ch = code.charAt(++i);
                if (mine) b.append(ch);
            }
        }
        return null;
    }

    // ---- discovery ----

    private static List<InterfaceAddress> interfaces() {
        List<InterfaceAddress> r = new ArrayList<>();
        try {
            for (NetworkInterface n : Collections.list(NetworkInterface.getNetworkInterfaces())) {
                if (!n.isUp() || n.isLoopback()) continue;
                for (InterfaceAddress a : n.getInterfaceAddresses()) {
                    if (a.getAddress() instanceof Inet4Address && a.getBroadcast() != null) r.add(a);
                }
            }
        } catch (Exception ignored) { }
        return r;
    }

    private void udpSend(String kind, InetAddress to) { udpSend(kind, to, null, null); }

    private void udpSend(String kind, InetAddress to, String peerId, String token) {
        try {
            JSONArray ips = new JSONArray();
            for (InterfaceAddress a : interfaces()) if (ips.length() < 8) ips.put(a.getAddress().getHostAddress());
            byte[] b = new JSONObject().put("ips", ips).put("to", peerId).put("token", token).put("app", "vegam").put("v", 1).put("p", Link.PROTO).put("kind", kind).put("id", id)
                    .put("name", name).put("os", osName).put("port", port).toString().getBytes(StandardCharsets.UTF_8);
            udp.send(new DatagramPacket(b, b.length, to, UDP_PORT));
        } catch (Exception ignored) { }
    }

    private void broadcast(String kind) {
        if (udp != null) for (InterfaceAddress a : interfaces()) udpSend(kind, a.getBroadcast());
    }

    private static boolean near(String ip, List<InterfaceAddress> mine) {
        if (!ip.matches("\\d{1,3}(\\.\\d{1,3}){3}")) return false;
        try {
            int a = java.nio.ByteBuffer.wrap(InetAddress.getByName(ip).getAddress()).getInt();
            for (InterfaceAddress i : mine) {
                int bits = i.getNetworkPrefixLength(), mask = bits == 0 ? 0 : -1 << (32 - bits);
                if ((a & mask) == (java.nio.ByteBuffer.wrap(i.getAddress().getAddress()).getInt() & mask)) return true;
            }
        } catch (IOException ignored) { }
        return false;
    }

    /** Addresses to try, best first. See the note in engine.js about phones sharing a hotspot. */
    private static List<String> addresses(String from, JSONArray ips) {
        List<InterfaceAddress> mine = interfaces();
        List<String> r = new ArrayList<>();
        if (near(from, mine)) r.add(from);
        for (int i = 0; ips != null && i < Math.min(8, ips.length()); i++) {
            String a = ips.optString(i);
            if (!r.contains(a) && near(a, mine)) r.add(a);
        }
        if (!r.contains(from)) r.add(from);
        return r;
    }

    /** Android has no time limit for a blocked write, so a send that stopped moving is cut here and then retried. */
    private void checkStalled() {
        List<Link> stuck = new ArrayList<>();
        List<Transfer> expired = new ArrayList<>();
        long now = System.currentTimeMillis();
        synchronized (this) {
            for (Transfer t : transfers) if (t.dir.equals("send") && t.status.equals("active") && now - t.last > IDLE_MS && t.link != null) stuck.add(t.link);
            for (Session x : sessions) if (x.expires > 0 && now > x.expires) { x.expires = 0; expired.add(x.t); }
        }
        for (Link l : stuck) l.close();
        for (Transfer t : expired) finish(t, "failed", "Connection lost. Send it again and it continues from here.");
    }

    private void announceLoop() {
        while (running) {
            broadcast("here");
            long now = System.currentTimeMillis();
            synchronized (this) {
                List<String> old = new ArrayList<>();
                for (Peer p : peers.values()) if (now - p.seen > PEER_TTL) old.add(p.id);
                for (String k : old) peers.remove(k);
            }
            checkStalled();
            host.onState();
            try { Thread.sleep(2500); } catch (InterruptedException e) { return; }
        }
    }

    private void listenLoop(DatagramSocket udp) {
        byte[] buf = new byte[2048];
        while (running) {
            try {
                DatagramPacket p = new DatagramPacket(buf, buf.length);
                udp.receive(p);
                JSONObject m = new JSONObject(new String(buf, 0, p.getLength(), StandardCharsets.UTF_8));
                if (!"vegam".equals(m.optString("app")) || m.optInt("v") != 1) continue;
                String pid = cut(m.getString("id"), 64);
                int pport = m.getInt("port");
                if (pid.equals(id) || pport < 1 || pport > 65535) continue;
                String kind = m.optString("kind");
                List<String> addrs = addresses(p.getAddress().getHostAddress(), m.optJSONArray("ips"));
                synchronized (this) {
                    if (kind.equals("bye")) {
                        peers.remove(pid);
                    } else if (peers.containsKey(pid) || peers.size() < 200) {
                        Peer q = new Peer();
                        q.id = pid; q.name = cut(m.optString("name", "Device"), 40); q.os = cut(m.optString("os"), 12);
                        q.addrs = addrs; q.port = pport; q.old = m.optInt("p") != Link.PROTO; q.seen = System.currentTimeMillis();
                        peers.put(pid, q);
                    }
                }
                if (kind.equals("here")) udpSend("reply", p.getAddress());
                if (kind.equals("call") && id.equals(m.optString("to")) && !m.optString("token").isEmpty()) {
                    String token = cut(m.getString("token"), 64);
                    if (answered.size() > 500) answered.clear();
                    if (answered.add(token)) pool.execute(() -> callBack(addrs, pport, token));
                }
                host.onState();
            } catch (JSONException ignored) {
            } catch (IOException e) {
                if (!running || udp.isClosed()) return;
                try { Thread.sleep(500); } catch (InterruptedException x) { return; }
            }
        }
    }

    // ---- state ----

    public synchronized JSONObject state() {
        try {
            JSONArray ips = new JSONArray(), ps = new JSONArray(), ts = new JSONArray();
            for (InterfaceAddress a : interfaces()) ips.put(a.getAddress().getHostAddress());
            for (Peer p : peers.values()) {
                ps.put(new JSONObject().put("id", p.id).put("name", p.name).put("os", p.os).put("addr", p.addrs.get(0)).put("old", p.old).put("trusted", pairs.has(p.id)));
            }
            JSONArray known = new JSONArray();
            for (java.util.Iterator<String> i = pairs.keys(); i.hasNext(); ) {
                String k = i.next();
                JSONObject p = pairs.getJSONObject(k);
                known.put(new JSONObject().put("id", k).put("name", p.optString("name")).put("os", p.optString("os")));
            }
            for (Transfer t : transfers) {
                ts.put(new JSONObject().put("id", t.id).put("dir", t.dir).put("peer", t.peer).put("status", t.status)
                        .put("code", t.code).put("bytes", t.bytes).put("total", t.total).put("files", t.files)
                        .put("fileIndex", t.fileIndex).put("current", t.current).put("speed", t.speed).put("max", t.max).put("peerId", t.peerId == null ? "" : t.peerId).put("secs", t.secs).put("error", t.error)
                        .put("trusted", t.trusted).put("confirm", t.confirm).put("warn", t.warn)
                        .put("again", t.src != null && t.finished() && !t.status.equals("done")));
            }
            return new JSONObject()
                    .put("self", new JSONObject().put("name", name).put("os", osName).put("ips", ips).put("port", port))
                    .put("peers", ps).put("transfers", ts).put("notice", notice)
                    .put("offer", offers.isEmpty() ? JSONObject.NULL : offers.get(0).view).put("trusted", known);
        } catch (JSONException e) {
            throw new IllegalStateException(e);
        }
    }

    public synchronized boolean active() {
        for (Transfer t : transfers) if (!t.finished()) return true;
        return !offers.isEmpty();
    }

    private synchronized Transfer newTransfer(String dir, String peer, Link link) {
        Transfer t = new Transfer();
        t.id = String.valueOf(++seq); t.dir = dir; t.peer = peer; t.link = link;
        transfers.add(0, t);
        for (int i = transfers.size() - 1; i >= 30; i--) if (transfers.get(i).finished()) transfers.remove(i);
        return t;
    }

    private void set(Transfer t, String status) {
        synchronized (this) { if (!t.finished()) t.status = status; }
        host.onState();
    }

    private void finish(Transfer t, String status, String error) {
        synchronized (this) {
            if (t.finished()) return;
            if (status.equals("done") && t.t0 > 0) {
                t.secs = Math.max(1, System.currentTimeMillis() - t.t0) / 1000.0;
                t.speed = t.moved / t.secs;
                t.max = Math.max(t.max, t.speed);
            }
            t.status = status; t.error = error; t.confirm = false;
            notifyAll();
        }
        host.onState();
        if (t.dir.equals("receive") && !status.equals("cancelled")) host.onReceived(t.peer, t.files, status.equals("done"));
    }

    private void progress(Transfer t, int n) {
        boolean show = false;
        synchronized (this) {
            t.bytes += n;
            t.moved += n;
            long now = System.currentTimeMillis();
            t.last = now;
            if (t.t0 == 0) t.t0 = now;
            if (t.tMark == 0) { t.tMark = now; t.bMark = t.bytes; t.wMark = now + 800; t.wBytes = -1; }
            // The highest speed over a full second. The first moments only fill the phone's own buffers, so they do not count.
            if (now >= t.wMark && t.wBytes < 0) { t.wMark = now; t.wBytes = t.bytes; }
            if (t.wBytes >= 0 && now - t.wMark >= 1000) { t.max = Math.max(t.max, (t.bytes - t.wBytes) * 1000.0 / (now - t.wMark)); t.wMark = now; t.wBytes = t.bytes; }
            if (now - t.tMark >= 400) {
                double inst = (t.bytes - t.bMark) * 1000.0 / (now - t.tMark);
                t.speed = t.speed > 0 ? t.speed * 0.6 + inst * 0.4 : inst;
                t.tMark = now; t.bMark = t.bytes;
                show = true;
            }
        }
        if (show) host.onState();
    }

    public void cancel(String tid) {
        Transfer hit = null;
        String was = "";
        synchronized (this) { for (Transfer t : transfers) if (t.id.equals(tid) && !t.finished()) { hit = t; was = t.status; } }
        if (hit == null) return;
        finish(hit, "cancelled", "");
        Session x = hit.session;
        Link l = hit.link;
        // Mid-send, the send loop first tells the other side; closing later is the fallback if it is stuck.
        long wait = hit.dir.equals("send") && (was.equals("active") || hit.talk) ? 1500 : 0;
        // Closing a socket is network work, which Android forbids on the screen thread.
        pool.execute(() -> {
            if (x != null) {
                synchronized (this) { if (x.status.equals("live")) x.status = "cancelled"; }
            }
            if (wait > 0) try { Thread.sleep(wait); } catch (InterruptedException ignored) { }
            if (l != null) l.close();
            if (x != null) { waitIdle(x); discard(x.batch); }
        });
    }

    /** Sends the same files again. What the other device already has is skipped. */
    public void again(String tid) {
        Transfer hit = null;
        synchronized (this) {
            for (Transfer t : transfers) if (t.id.equals(tid) && t.finished() && t.src != null) hit = t;
            if (hit != null) transfers.remove(hit);
        }
        if (hit == null) return;
        Transfer t = hit;
        pool.execute(() -> sendTo(t.addrs, t.port, t.peer, t.src, t.peerId));
    }

    private void waitIdle(Session x) {
        synchronized (this) {
            long end = System.currentTimeMillis() + 8000;
            while (x.busy && System.currentTimeMillis() < end) {
                try { wait(200); } catch (InterruptedException e) { return; }
            }
        }
    }

    public void clearFinished() {
        synchronized (this) {
            for (int i = transfers.size() - 1; i >= 0; i--) if (transfers.get(i).finished()) transfers.remove(i);
        }
        host.onState();
    }

    public void answer(String oid, boolean yes) {
        synchronized (this) {
            for (Offer o : offers) if (oid.equals(o.view.optString("id"))) { o.yes = yes; o.latch.countDown(); }
        }
    }

    // ---- send ----

    public void sendToPeer(String peerId, List<? extends Source> files) {
        Peer p;
        synchronized (this) { p = peers.get(peerId); }
        if (p != null) pool.execute(() -> sendTo(p.addrs, p.port, p.name, files, p.id));
    }

    public void sendToAddress(String addr, List<? extends Source> files) {
        pool.execute(() -> sendTo(Collections.singletonList(addr), TCP_PORT, addr, files, null));
    }

    private static Link dial(String addr, int toPort, int ms) throws Exception {
        Socket s = new Socket();
        s.setSendBufferSize(2 * Link.CHUNK);
        try {
            s.connect(new InetSocketAddress(addr, toPort), ms);
            return new Link(s);
        } catch (IOException e) {
            s.close();
            throw e;
        }
    }

    /** The other device could not connect to us, so we connect to it and it sends over that. */
    private void callBack(List<String> addrs, int toPort, String token) {
        for (String a : addrs) {
            Link l;
            try { l = dial(a, toPort, 3000); } catch (Exception e) { continue; }
            try {
                l.writeJsonRaw(new JSONObject().put("app", "vegam").put("v", Link.PROTO).put("call", token));
            } catch (Exception e) { l.close(); return; }
            receive(l, null);
            return;
        }
    }

    private Link connectTo(List<String> addrs, int toPort, String peerId, Transfer t) throws Exception {
        List<String> tried = new ArrayList<>();
        for (String a : addrs) {
            try {
                return dial(a, toPort, 4000);
            } catch (Exception e) {
                tried.add((e instanceof SocketTimeoutException ? "timeout " : e.getClass().getSimpleName() + " ") + a + ":" + toPort);
            }
            if (t.finished()) throw new IOException("Cancelled");
        }
        if (peerId != null && udp != null) {
            String token = java.util.UUID.randomUUID().toString();
            CompletableFuture<Link> f = new CompletableFuture<>();
            calls.put(token, f);
            try {
                for (int i = 0; i < 10 && !t.finished(); i++) {
                    for (String a : addrs) udpSend("call", InetAddress.getByName(a), peerId, token);
                    try { return f.get(800, TimeUnit.MILLISECONDS); } catch (TimeoutException ignored) { }
                }
            } finally {
                calls.remove(token);
            }
        }
        throw new NetException("Could not connect. Check that Vegam is open on the other device, both are on the same Wi-Fi, and no VPN is on. (" + String.join(", ", tried) + ")");
    }

    void sendTo(List<String> addrs, int toPort, String peerName, List<? extends Source> files, String peerId) {
        Transfer t = newTransfer("send", peerName, null);
        synchronized (this) {
            t.src = files; t.addrs = addrs; t.port = toPort; t.peerId = peerId;
            t.files = files.size();
            for (Source f : files) t.total += f.size();
        }
        host.onState();
        long giveUp = 0;
        while (!t.finished()) {
            long before = t.moved;
            try {
                attempt(t);
            } catch (Exception e) {
                if (t.finished()) break;
                if (t.moved > before || giveUp == 0) giveUp = System.currentTimeMillis() + RETRY_MS;
                if (!isNet(e) || t.key == null || System.currentTimeMillis() > giveUp) { finish(t, "failed", friendly(e)); break; }
                pause(t);
                try { Thread.sleep(2000); } catch (InterruptedException x) { break; }
            }
        }
    }

    private void pause(Transfer t) {
        synchronized (this) {
            if (!t.finished()) t.status = "paused";
            t.speed = 0; t.tMark = 0; t.last = Long.MAX_VALUE;
        }
        host.onState();
    }

    /** One connection's worth of sending. t.key proves to the receiver that this continues an accepted transfer. */
    private void attempt(Transfer t) throws Exception {
        List<? extends Source> files = t.src;
        Link link = null;
        try {
            Peer p;
            synchronized (this) { p = t.peerId == null ? null : peers.get(t.peerId); }
            link = connectTo(p != null ? p.addrs : t.addrs, p != null ? p.port : t.port, t.peerId, t);
            t.link = link;
            if (t.finished()) return;
            String code = link.handshakeSender(id);
            JSONObject who = link.recvJson(Link.HANDSHAKE_MS);
            String whoId = cut(who.getString("id"), 64);
            byte[] key = pairKey(whoId);
            if (t.peerId != null && !whoId.equals(t.peerId)) throw new IOException("A different device answered. Try again.");
            boolean trusted = key != null && Link.same(who.optString("rp"), link.tag(key, "r"));
            // A device that is not trusted yet learns the file names only after the codes were compared.
            JSONArray names = new JSONArray(), list = new JSONArray();
            StringBuilder sig = new StringBuilder();
            for (Source f : files) {
                if (trusted && names.length() < 5) names.put(f.name());
                list.put(new JSONObject().put("name", f.name()).put("size", f.size()));
                sig.append(JSONObject.quote(f.name())).append(f.size()).append(',').append(f.modified());
            }
            link.sendJson(new JSONObject().put("id", id).put("name", name).put("os", osName).put("count", files.size()).put("total", t.total)
                    .put("batch", Link.b64(Link.sha(sig.toString().getBytes(StandardCharsets.UTF_8)))).put("names", names)
                    .put("sp", key == null ? "" : link.tag(key, "s")).put("proof", t.key == null ? "" : link.tag(t.key, "resume")));
            CountDownLatch answered = new CountDownLatch(1);
            Runnable show = () -> {
                synchronized (this) {
                    if (!t.finished()) {
                        t.code = trusted ? "" : code; t.trusted = trusted; t.confirm = !trusted; t.yes = trusted;
                        t.warn = !trusted && (key != null || pairKey(t.peerId) != null);
                        t.status = "waiting";
                    }
                }
                host.onState();
            };
            if (t.key == null || !trusted) show.run();
            else pool.execute(() -> {
                // A known transfer is answered at once. If not, the other person is being asked again.
                try { if (!answered.await(2500, TimeUnit.MILLISECONDS)) show.run(); } catch (InterruptedException ignored) { }
            });
            JSONObject a;
            try { a = link.recvJson(DECISION_MS); } finally { answered.countDown(); }
            if (!a.optBoolean("accept")) {
                switch (a.optString("reason")) {
                    case "busy": finish(t, "failed", "The other device is busy. Try again."); break;
                    case "cancelled": finish(t, "cancelled", "Cancelled on the other device"); break;
                    case "failed": finish(t, "failed", "The other device could not save the files"); break;
                    case "space": finish(t, "failed", "Not enough free space on " + t.peer + "."
                            + (a.has("free") ? " It has " + size(a.getLong("free")) + " free and this needs " + size(a.getLong("need")) + "." : "")); break;
                    default: finish(t, "declined", "");
                }
                return;
            }
            if (a.optBoolean("complete")) {
                synchronized (this) { t.bytes = t.total; }
                finish(t, "done", "");
                return;
            }
            t.talk = true;
            if (!trusted) {
                // Both sides must agree: the other person accepted, now this one has to have compared the codes.
                long end = System.currentTimeMillis() + DECISION_MS;
                while (true) {
                    synchronized (this) { if (!t.yes && !t.finished()) wait(200); if (t.yes) break; }
                    if (t.finished()) throw new IOException("Cancelled");
                    if (link.goneWithin(1)) throw new IOException("The other device closed the connection");
                    if (System.currentTimeMillis() > end) throw new IOException("The codes were not confirmed in time");
                }
                trust(whoId, link.pairKey, cut(who.optString("name", t.peer), 40), cut(who.optString("os"), 12));
                synchronized (this) { t.trusted = true; }
            }
            if (t.finished()) throw new IOException("Cancelled");
            link.sendJson(new JSONObject().put("files", list));
            JSONObject from = link.recvJson(60000).optJSONObject("from");
            t.key = link.resumeKey;
            int i = from == null ? 0 : from.getInt("i");
            long off = from == null ? 0 : from.getLong("off");
            if (i < 0 || i > files.size() || off < 0 || off > (i < files.size() ? files.get(i).size() : 0)) throw new IOException("Unexpected data from the other device");
            synchronized (this) {
                t.bytes = off;
                for (int k = 0; k < i; k++) t.bytes += files.get(k).size();
                if (!t.finished()) t.status = "active";
                t.tMark = 0; t.last = System.currentTimeMillis();
            }
            host.onState();
            byte[] buf = new byte[Link.CHUNK + 1];
            buf[0] = 1;
            for (; i < files.size(); i++, off = 0) {
                Source f = files.get(i);
                synchronized (this) { t.fileIndex = i + 1; t.current = f.name(); }
                long left = f.size() - off;
                if (left == 0) continue;
                try (InputStream in = f.open()) {
                    skip(in, off, f.name());
                    while (left > 0) {
                        if (t.finished()) throw new IOException("Cancelled");
                        int want = (int) Math.min(Link.CHUNK, left), got = 0;
                        while (got < want) {
                            int r = in.read(buf, 1 + got, want - got);
                            if (r < 0) throw new IOException("“" + f.name() + "” changed while sending");
                            got += r;
                        }
                        link.send(buf, got + 1);
                        left -= got;
                        progress(t, got);
                    }
                }
            }
            synchronized (this) { t.last = Long.MAX_VALUE; }
            if (!link.recvJson(60000).optBoolean("done")) throw new IOException("The other device could not save the files");
            finish(t, "done", "");
        } catch (Exception e) {
            if (link != null && link.ready() && !isNet(e)) sayCancelled(link);
            throw e;
        } finally {
            t.talk = false;
            if (link != null) link.close();
        }
    }

    /** Tells the receiver this was stopped on purpose, then gives the message time to leave. */
    private static void sayCancelled(Link link) {
        try {
            link.sendJson(new JSONObject().put("cancel", true));
            link.sock.shutdownOutput();
            link.goneWithin(1000);
        } catch (Exception ignored) { }
    }

    private static void skip(InputStream in, long n, String name) throws IOException {
        while (n > 0) {
            long k = in.skip(n);
            if (k <= 0) {
                if (in.read() < 0) throw new IOException("“" + name + "” changed while sending");
                k = 1;
            }
            n -= k;
        }
    }

    // ---- receive ----

    private void acceptLoop() {
        while (running) {
            try {
                Socket s = server.accept();
                pool.execute(() -> incoming(s));
            } catch (IOException e) {
                if (!running) return;
                try { Thread.sleep(300); } catch (InterruptedException x) { return; }
            }
        }
    }

    private void incoming(Socket s) {
        Link l = null;
        try {
            JSONObject h;
            try {
                if (opening.incrementAndGet() > 30) throw new IOException("Too many connections");
                l = new Link(s);
                h = l.readJsonRaw();
            } finally { opening.decrementAndGet(); }
            String token = h.optString("call");
            if (token.isEmpty()) { receive(l, h); return; }
            CompletableFuture<Link> f = calls.remove(token);
            if (f == null || !f.complete(l)) l.close();
        } catch (Exception e) {
            if (l != null) l.close();
            else try { s.close(); } catch (IOException ignored) { }
        }
    }

    private void refuse(Link link, String reason) throws Exception { refuse(link, new JSONObject().put("reason", reason)); }

    private void refuse(Link link, JSONObject why) throws Exception {
        link.sendJson(why.put("accept", false));
        link.goneWithin(1500);
    }

    /** Asks the person. Returns false if they said no or the sender left. */
    private boolean ask(Link link, JSONObject view, String peer, int n, String batch) throws Exception {
        Offer mine = new Offer();
        boolean busy;
        synchronized (this) {
            busy = offers.size() >= 5 || !running;
            for (Session x : sessions) if (x.busy && x.batch.equals(batch)) busy = true;
            if (!busy) {
                mine.view = view.put("id", "o" + (++seq));
                offers.add(mine);
            }
        }
        if (busy) { refuse(link, "busy"); return false; }
        boolean gone = false;
        try {
            host.onOffer(peer, n);
            host.onState();
            long end = System.currentTimeMillis() + DECISION_MS - 20000;
            while (!gone && System.currentTimeMillis() < end && !mine.latch.await(1, TimeUnit.MILLISECONDS)) gone = link.goneWithin(250);
        } finally {
            synchronized (this) { offers.remove(mine); }
            host.onState();
        }
        if (gone) return false;
        if (!mine.yes) { refuse(link, ""); return false; }
        return true;
    }

    private void receive(Link link, JSONObject hello) {
        Transfer t = null;
        Session ses = null;
        Sink sink = null;
        String batch = "";
        try {
            JSONObject h = hello != null ? hello : link.readJsonRaw();
            String code = link.handshakeReceiver(h);
            String sender = cut(h.getString("id"), 64);
            byte[] key = pairKey(sender);
            link.sendJson(new JSONObject().put("id", id).put("name", name).put("os", osName).put("rp", key == null ? "" : link.tag(key, "r")));
            JSONObject o = link.recvJson(Link.HANDSHAKE_MS);
            boolean trusted = key != null && Link.same(o.optString("sp"), link.tag(key, "s"));
            int n = o.getInt("count");
            long total = o.getLong("total");
            if (!h.getString("id").equals(o.optString("id")) || n < 1 || n > MAX_FILES || total < 0 || total > (1L << 53)) throw new IOException("Unexpected data from the other device");
            batch = Link.b64(Link.sha((sender + "|" + o.getString("batch")).getBytes(StandardCharsets.UTF_8)));
            String peer = cut(o.optString("name", "Device"), 40), os = cut(o.optString("os"), 12);

            // Same transfer, new connection: proven with a key only the accepted sender has.
            String proof = o.optString("proof");
            synchronized (this) {
                for (Session x : sessions) {
                    if (!proof.isEmpty() && x.batch.equals(batch) && x.key != null && Link.same(proof, link.tag(x.key, "resume"))) ses = x;
                }
            }
            if (ses != null) {
                Link before = ses.link;
                if (ses.status.equals("live") && before != null) { before.close(); waitIdle(ses); }
                if (ses.status.equals("done")) {
                    link.sendJson(new JSONObject().put("accept", true).put("complete", true));
                    link.goneWithin(1500);
                    return;
                }
                if (!ses.status.equals("live")) { refuse(link, ses.status); return; }
                t = ses.t;
            } else {
                long have = Math.min(total, stored(batch)), free = host.freeSpace() - SPARE;
                synchronized (this) { for (Transfer x : transfers) if (x.dir.equals("receive") && !x.finished()) free -= x.total - x.bytes; }
                if (total - have > free) {
                    JSONObject why = new JSONObject().put("reason", "space");
                    if (trusted) why.put("need", total - have).put("free", Math.max(0, free));
                    Transfer f = newTransfer("receive", peer, null);
                    synchronized (this) { f.total = total; f.files = n; }
                    finish(f, "failed", "Not enough free space here. This needs " + size(total - have) + " and " + size(Math.max(0, free)) + " is free.");
                    refuse(link, why);
                    return;
                }
                JSONArray names = new JSONArray(), sent = o.optJSONArray("names");
                for (int i = 0; sent != null && i < Math.min(5, sent.length()); i++) names.put(String.join("/", safeParts(sent.getString(i))));
                JSONObject view = new JSONObject().put("peer", peer).put("os", os).put("code", trusted ? "" : code).put("trusted", trusted).put("warn", !trusted && key != null)
                        .put("files", n).put("total", total).put("names", names).put("have", have);
                if (!ask(link, view, peer, n, batch)) return;
                List<Transfer> replaced = new ArrayList<>();
                synchronized (this) {
                    for (int i = sessions.size() - 1; i >= 0; i--) {
                        Session x = sessions.get(i);
                        if (x.batch.equals(batch)) { if (x.status.equals("live")) replaced.add(x.t); sessions.remove(i); }
                        else if (i > 30 && !x.busy) sessions.remove(i);
                    }
                }
                for (Transfer x : replaced) finish(x, "cancelled", "");
                t = newTransfer("receive", peer, link);
                ses = new Session();
                ses.batch = batch;
                ses.t = t;
                synchronized (this) { sessions.add(0, ses); t.code = trusted ? "" : code; t.trusted = trusted; t.total = total; t.files = n; t.status = "checking"; }
            }
            synchronized (this) {
                t.link = ses.link = link;
                t.session = ses;
                ses.busy = true;
                ses.expires = 0;
            }
            host.onState();
            link.sendJson(new JSONObject().put("accept", true));
            JSONObject reply = link.recvJson(DECISION_MS);
            if (reply.optBoolean("cancel")) { finish(t, "cancelled", "Cancelled on the other device"); throw new IOException("Cancelled"); }
            // What arrives must be what was agreed to.
            JSONArray files = reply.getJSONArray("files");
            long sum = 0;
            for (int i = 0; i < files.length(); i++) {
                long z = files.getJSONObject(i).getLong("size");
                files.getJSONObject(i).getString("name");
                if (z < 0 || z > total) throw new IOException("Unexpected data from the other device");
                sum += z;
            }
            if (files.length() != n || sum != total) throw new IOException("Unexpected data from the other device");
            if (!trusted) {
                trust(sender, link.pairKey, peer, os);
                synchronized (this) { t.trusted = true; }
            }
            ses.key = link.resumeKey;
            JSONObject j;
            synchronized (this) {
                j = journal.optJSONObject(batch);
                if (j == null) { j = new JSONObject().put("i", 0).put("part", "").put("tops", new JSONObject()); journal.put(batch, j); }
                j.put("ts", System.currentTimeMillis());
            }
            long[] at = position(j, files);
            long off = at[1];
            synchronized (this) {
                t.bytes = at[2]; t.tMark = 0; t.speed = 0;
                if (!t.finished()) t.status = "active";
            }
            link.sendJson(new JSONObject().put("from", new JSONObject().put("i", at[0]).put("off", off)));
            saveJournal(true);
            host.onState();
            for (int i = (int) at[0]; i < n; i++, off = 0) {
                JSONObject f = files.getJSONObject(i);
                String[] parts = safeParts(f.getString("name"));
                if (parts.length > 1) {
                    JSONObject tops = j.getJSONObject("tops");
                    if (!tops.has(parts[0])) {
                        String free = host.freeFolder(parts[0]);
                        synchronized (this) { tops.put(parts[0], free); }
                    }
                    parts[0] = tops.getString(parts[0]);
                }
                synchronized (this) { t.fileIndex = i + 1; t.current = String.join("/", parts); }
                long left = f.getLong("size") - off;
                String part = j.optString("part");
                sink = part.isEmpty() ? host.create(parts, f.getLong("size")) : host.reopen(part);
                synchronized (this) { j.put("part", sink.token()); }
                saveJournal(false);
                while (left > 0) {
                    link.recv(IDLE_MS);
                    if (link.type == 0) { finish(t, "cancelled", "Cancelled on the other device"); throw new IOException("Cancelled"); }
                    int got = link.len - 1;
                    if (link.type != 1 || got < 1 || got > left) throw new IOException("Unexpected data from the other device");
                    sink.out().write(link.data, 1, got);
                    left -= got;
                    progress(t, got);
                }
                sink.out().close();
                if (host.partSize(sink.token()) != f.getLong("size")) throw new IOException("Could not save “" + t.current + "”");
                sink.commit();
                sink = null;
                synchronized (this) { j.put("part", "").put("i", i + 1).put("done", j.optLong("done") + f.getLong("size")); }
            }
            synchronized (this) { ses.status = "done"; journal.remove(batch); }
            saveJournal(true);
            finish(t, "done", "");
            try {
                link.sendJson(new JSONObject().put("done", true));
                // Let the sender hang up first so the last message is not lost.
                link.goneWithin(3000);
            } catch (Exception ignored) { }
        } catch (Exception e) {
            if (sink != null) try { sink.out().close(); } catch (IOException ignored) { }
            link.close();
            if (t == null || ses == null || ses.link != link) return;
            if (!running) {
                saveJournal(true);
            } else if (isNet(e) && ses.key != null && ses.status.equals("live") && !t.finished()) {
                pause(t);
                synchronized (this) { ses.expires = System.currentTimeMillis() + RETRY_MS + 30000; }
                saveJournal(true);
            } else {
                synchronized (this) { if (ses.status.equals("live")) ses.status = t.finished() ? "cancelled" : "failed"; }
                finish(t, "failed", friendly(e));
                discard(batch);
            }
        } finally {
            synchronized (this) {
                if (ses != null && ses.link == link) ses.busy = false;
                notifyAll();
            }
            link.close();
            host.onState();
        }
    }

    // ---- helpers ----

    private static String size(long n) {
        String[] u = {"bytes", "KB", "MB", "GB", "TB"};
        double v = n;
        int i = 0;
        for (; v >= 999.5 && i < 4; i++) v /= 1000;
        return String.format(java.util.Locale.ROOT, i > 0 && v < 9.95 ? "%.1f " : "%.0f ", v) + u[i];
    }

    static String cut(String s, int n) { return s.length() > n ? s.substring(0, n) : s; }

    /** Turns a name sent by another device into a path that cannot leave the save folder. */
    static String[] safeParts(String raw) {
        List<String> r = new ArrayList<>();
        for (String p : raw.split("[\\\\/]+")) {
            String s = java.text.Normalizer.normalize(p, java.text.Normalizer.Form.NFC).replaceAll("[\\u0000-\\u001f\\u007f<>:\"|?*\\u202a-\\u202e\\u2066-\\u2069]", "_").replaceAll("[. ]+$", "").trim();
            if (s.getBytes(StandardCharsets.UTF_8).length > 200) {
                int dot = s.lastIndexOf('.');
                String ext = dot > 0 ? cut(s.substring(dot), 20) : "";
                s = s.substring(0, s.offsetByCodePoints(0, Math.min(60, s.codePointCount(0, s.length())))) + ext;
            }
            if (!s.isEmpty() && !s.equals(".") && !s.equals("..")) r.add(s);
        }
        if (r.isEmpty()) r.add("file");
        if (r.size() > 20) r = r.subList(r.size() - 20, r.size());
        return r.toArray(new String[0]);
    }

    private static boolean isNet(Exception e) {
        return e instanceof NetException || e instanceof SocketException || e instanceof SocketTimeoutException || e instanceof EOFException;
    }

    private static String friendly(Exception e) {
        if (e instanceof SocketTimeoutException) return "The other device stopped responding";
        if (e instanceof SocketException || e instanceof EOFException) return "Connection lost";
        if (e instanceof FileNotFoundException) return "A file was moved or deleted";
        if (e instanceof java.security.GeneralSecurityException) return "Security check failed";
        String m = e.getMessage();
        if (m != null && m.contains("ENOSPC")) return "Not enough free space";
        return m == null ? "Something went wrong" : m;
    }
}
