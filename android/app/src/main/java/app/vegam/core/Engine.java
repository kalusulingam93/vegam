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
import java.util.Collections;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.TreeMap;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;

/** Transfer engine with no Android code in it, so it can be tested on a computer. Twin of desktop/engine.js. */
public final class Engine {
    public static final int UDP_PORT = 47800, TCP_PORT = 47801;
    private static final int MAX_FILES = 20000, DECISION_MS = 150000, IDLE_MS = 30000, PEER_TTL = 10000;

    public interface Source {
        String name();
        long size();
        InputStream open() throws Exception;
    }

    public interface Sink {
        OutputStream out();
        void commit() throws Exception;
        void abort();
    }

    public interface Host {
        /** parts is a cleaned relative path; the host must never overwrite an existing file. */
        Sink create(String transferId, String[] parts, long size) throws Exception;
        void onState();
        void onOffer(String peer, int files);
    }

    private static final class Peer {
        String id, name, os, addr;
        int port;
        long seen;
    }

    private static final class Transfer {
        String id, dir, peer, status = "connecting", code = "", current = "", error = "";
        long bytes, total, t0, tMark, bMark;
        int files, fileIndex;
        double speed;
        volatile Link link;

        boolean finished() {
            return status.equals("done") || status.equals("failed") || status.equals("declined") || status.equals("cancelled");
        }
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
    private Offer offer;
    private int seq;
    private String notice = "";
    private volatile boolean running;
    private ServerSocket server;
    private DatagramSocket udp;
    private int port;
    private final ExecutorService pool = Executors.newCachedThreadPool();

    public Engine(String id, String name, String osName, Host host) {
        this.id = id; this.name = name; this.osName = osName; this.host = host;
    }

    public void setName(String n) { name = n; host.onState(); }

    /** Opens the ports. Call from a background thread. */
    public void start() throws IOException {
        running = true;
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
            udp = new DatagramSocket(null);
            udp.setReuseAddress(true);
            udp.setBroadcast(true);
            udp.bind(new InetSocketAddress(UDP_PORT));
            pool.execute(this::listenLoop);
            pool.execute(this::announceLoop);
        } catch (SocketException e) {
            notice = "Automatic search is blocked on this phone. Use “Add by address”.";
        }
        host.onState();
    }

    public void stop() {
        if (!running) return;
        running = false;
        List<String> ids = new ArrayList<>();
        synchronized (this) {
            for (Transfer t : transfers) ids.add(t.id);
            if (offer != null) offer.latch.countDown();
        }
        for (String t : ids) cancel(t);
        pool.execute(() -> {
            broadcast("bye");
            if (udp != null) udp.close();
            try { server.close(); } catch (IOException ignored) { }
            pool.shutdown();
        });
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

    private void udpSend(String kind, InetAddress to) {
        try {
            byte[] b = new JSONObject().put("app", "vegam").put("v", 1).put("kind", kind).put("id", id)
                    .put("name", name).put("os", osName).put("port", port).toString().getBytes(StandardCharsets.UTF_8);
            udp.send(new DatagramPacket(b, b.length, to, UDP_PORT));
        } catch (Exception ignored) { }
    }

    private void broadcast(String kind) {
        if (udp != null) for (InterfaceAddress a : interfaces()) udpSend(kind, a.getBroadcast());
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
            host.onState();
            try { Thread.sleep(2500); } catch (InterruptedException e) { return; }
        }
    }

    private void listenLoop() {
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
                synchronized (this) {
                    if (kind.equals("bye")) {
                        peers.remove(pid);
                    } else if (peers.containsKey(pid) || peers.size() < 200) {
                        Peer q = new Peer();
                        q.id = pid; q.name = cut(m.optString("name", "Device"), 40); q.os = cut(m.optString("os"), 12);
                        q.addr = p.getAddress().getHostAddress(); q.port = pport; q.seen = System.currentTimeMillis();
                        peers.put(pid, q);
                    }
                }
                if (kind.equals("here")) udpSend("reply", p.getAddress());
                host.onState();
            } catch (JSONException ignored) {
            } catch (IOException e) {
                if (!running) return;
                try { Thread.sleep(500); } catch (InterruptedException x) { return; }
            }
        }
    }

    // ---- state ----

    public synchronized JSONObject state() {
        try {
            JSONArray ips = new JSONArray(), ps = new JSONArray(), ts = new JSONArray();
            for (InterfaceAddress a : interfaces()) ips.put(a.getAddress().getHostAddress());
            for (Peer p : peers.values()) ps.put(new JSONObject().put("id", p.id).put("name", p.name).put("os", p.os).put("addr", p.addr));
            for (Transfer t : transfers) {
                ts.put(new JSONObject().put("id", t.id).put("dir", t.dir).put("peer", t.peer).put("status", t.status)
                        .put("code", t.code).put("bytes", t.bytes).put("total", t.total).put("files", t.files)
                        .put("fileIndex", t.fileIndex).put("current", t.current).put("speed", t.speed).put("error", t.error));
            }
            return new JSONObject()
                    .put("self", new JSONObject().put("name", name).put("os", osName).put("ips", ips).put("port", port))
                    .put("peers", ps).put("transfers", ts).put("notice", notice)
                    .put("offer", offer == null ? JSONObject.NULL : offer.view);
        } catch (JSONException e) {
            throw new IllegalStateException(e);
        }
    }

    public synchronized boolean active() {
        for (Transfer t : transfers) if (!t.finished()) return true;
        return offer != null;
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
            if (status.equals("done") && t.t0 > 0) t.speed = t.total * 1000.0 / Math.max(1, System.currentTimeMillis() - t.t0);
            t.status = status; t.error = error;
        }
        host.onState();
    }

    private void progress(Transfer t, int n) {
        boolean show = false;
        synchronized (this) {
            t.bytes += n;
            long now = System.currentTimeMillis();
            if (t.t0 == 0) { t.t0 = t.tMark = now; t.bMark = t.bytes; }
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
        synchronized (this) { for (Transfer t : transfers) if (t.id.equals(tid) && !t.finished()) hit = t; }
        if (hit == null) return;
        finish(hit, "cancelled", "");
        Link l = hit.link;
        // Closing a socket is network work, which Android forbids on the screen thread.
        if (l != null) pool.execute(l::close);
    }

    public void clearFinished() {
        synchronized (this) {
            for (int i = transfers.size() - 1; i >= 0; i--) if (transfers.get(i).finished()) transfers.remove(i);
        }
        host.onState();
    }

    public void answer(String oid, boolean yes) {
        synchronized (this) {
            if (offer == null || !oid.equals(offer.view.optString("id"))) return;
            offer.yes = yes;
            offer.latch.countDown();
        }
    }

    // ---- send ----

    public void sendToPeer(String peerId, List<? extends Source> files) {
        Peer p;
        synchronized (this) { p = peers.get(peerId); }
        if (p != null) pool.execute(() -> sendTo(p.addr, p.port, p.name, files));
    }

    public void sendToAddress(String addr, List<? extends Source> files) {
        pool.execute(() -> sendTo(addr, TCP_PORT, addr, files));
    }

    void sendTo(String addr, int toPort, String peerName, List<? extends Source> files) {
        Transfer t = newTransfer("send", peerName, null);
        Link link = null;
        try {
            JSONArray list = new JSONArray();
            long total = 0;
            for (Source f : files) {
                list.put(new JSONObject().put("name", f.name()).put("size", f.size()));
                total += f.size();
            }
            synchronized (this) { t.files = files.size(); t.total = total; }
            host.onState();
            Socket s = new Socket();
            s.setSendBufferSize(2 * Link.CHUNK);
            try {
                s.connect(new InetSocketAddress(addr, toPort), 8000);
            } catch (IOException e) {
                throw new IOException("Could not connect. Check that both devices are on the same Wi-Fi and the firewall allows Vegam.");
            }
            link = new Link(s);
            t.link = link;
            if (t.finished()) return;
            String code = link.handshakeSender();
            synchronized (this) { t.code = code; }
            link.sendJson(new JSONObject().put("id", id).put("name", name).put("os", osName).put("files", list));
            set(t, "waiting");
            JSONObject a = link.recvJson(DECISION_MS);
            if (!a.optBoolean("accept")) {
                boolean busy = "busy".equals(a.optString("reason"));
                finish(t, busy ? "failed" : "declined", busy ? "The other device is busy. Try again." : "");
                return;
            }
            set(t, "active");
            byte[] buf = new byte[Link.CHUNK + 1];
            buf[0] = 1;
            for (int i = 0; i < files.size(); i++) {
                Source f = files.get(i);
                synchronized (this) { t.fileIndex = i + 1; t.current = f.name(); }
                long left = f.size();
                if (left == 0) continue;
                try (InputStream in = f.open()) {
                    while (left > 0) {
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
            if (!link.recvJson(DECISION_MS).optBoolean("done")) throw new IOException("The other device could not save the files");
            finish(t, "done", "");
        } catch (Exception e) {
            finish(t, "failed", friendly(e));
        } finally {
            if (link != null) link.close();
        }
    }

    // ---- receive ----

    private void acceptLoop() {
        while (running) {
            try {
                Socket s = server.accept();
                pool.execute(() -> receive(s));
            } catch (IOException e) {
                if (!running) return;
                try { Thread.sleep(300); } catch (InterruptedException x) { return; }
            }
        }
    }

    private void receive(Socket s) {
        Transfer t = null;
        Sink sink = null;
        Link link = null;
        Offer mine = null;
        try {
            link = new Link(s);
            String code = link.handshakeReceiver();
            JSONObject o = link.recvJson(Link.HANDSHAKE_MS);
            JSONArray files = o.getJSONArray("files");
            int n = files.length();
            if (n < 1 || n > MAX_FILES) throw new IOException("Unexpected data from the other device");
            long total = 0;
            JSONArray names = new JSONArray();
            for (int i = 0; i < n; i++) {
                long z = files.getJSONObject(i).getLong("size");
                if (z < 0 || z > (1L << 53)) throw new IOException("Unexpected data from the other device");
                total += z;
                if (i < 5) names.put(String.join("/", safeParts(files.getJSONObject(i).getString("name"))));
            }
            String peer = cut(o.optString("name", "Device"), 40);
            boolean busy;
            synchronized (this) {
                busy = offer != null || !running;
                if (!busy) {
                    mine = new Offer();
                    mine.view = new JSONObject().put("id", "o" + (++seq)).put("peer", peer).put("os", cut(o.optString("os"), 12))
                            .put("code", code).put("files", n).put("total", total).put("names", names);
                    offer = mine;
                }
            }
            if (busy) { link.sendJson(new JSONObject().put("accept", false).put("reason", "busy")); return; }
            host.onOffer(peer, n);
            host.onState();
            long end = System.currentTimeMillis() + DECISION_MS - 20000;
            boolean gone = false;
            while (!gone && System.currentTimeMillis() < end && !mine.latch.await(1, TimeUnit.MILLISECONDS)) gone = link.goneWithin(250);
            synchronized (this) { offer = null; }
            host.onState();
            if (gone) return;
            if (!mine.yes) { link.sendJson(new JSONObject().put("accept", false)); return; }

            t = newTransfer("receive", peer, link);
            synchronized (this) { t.status = "active"; t.code = code; t.total = total; t.files = n; }
            link.sendJson(new JSONObject().put("accept", true));
            host.onState();
            for (int i = 0; i < n; i++) {
                JSONObject f = files.getJSONObject(i);
                String[] parts = safeParts(f.getString("name"));
                synchronized (this) { t.fileIndex = i + 1; t.current = String.join("/", parts); }
                long left = f.getLong("size");
                sink = host.create(t.id, parts, left);
                while (left > 0) {
                    link.recv(IDLE_MS);
                    int got = link.len - 1;
                    if (link.type != 1 || got < 1 || got > left) throw new IOException("Unexpected data from the other device");
                    sink.out().write(link.data, 1, got);
                    left -= got;
                    progress(t, got);
                }
                sink.out().close();
                sink.commit();
                sink = null;
            }
            link.sendJson(new JSONObject().put("done", true));
            finish(t, "done", "");
            // Let the sender hang up first so the last message is not lost.
            try { link.goneWithin(3000); } catch (IOException ignored) { }
        } catch (Exception e) {
            if (t != null) finish(t, "failed", friendly(e));
        } finally {
            synchronized (this) { if (mine != null && offer == mine) offer = null; }
            if (sink != null) {
                try { sink.out().close(); } catch (IOException ignored) { }
                sink.abort();
            }
            if (link != null) link.close();
            else try { s.close(); } catch (IOException ignored) { }
            host.onState();
        }
    }

    // ---- helpers ----

    static String cut(String s, int n) { return s.length() > n ? s.substring(0, n) : s; }

    /** Turns a name sent by another device into a path that cannot leave the save folder. */
    static String[] safeParts(String raw) {
        List<String> r = new ArrayList<>();
        for (String p : raw.split("[\\\\/]+")) {
            String s = p.replaceAll("[\\u0000-\\u001f\\u007f<>:\"|?*\\u202a-\\u202e\\u2066-\\u2069]", "_").replaceAll("[. ]+$", "").trim();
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
