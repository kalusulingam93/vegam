package app.vegam.core;
import java.io.*; import java.nio.file.*; import java.util.*;
/** Runs the Android engine on a computer. Commands on stdin: send PEER FILE.. | yes | no | cancel | quit */
public class Peer {
    public static void main(String[] a) throws Exception {
        Path dir = Paths.get(a[0]); Files.createDirectories(dir);
        Engine[] e = new Engine[1]; String[] last = {""};
        e[0] = new Engine("j", "Phone", "android", new Engine.Host() {
            public Engine.Sink create(String t, String[] parts, long size) throws Exception {
                Path p = dir.resolve(String.join("/", parts)); Files.createDirectories(p.getParent());
                Path tmp = Paths.get(p + ".part"); OutputStream o = Files.newOutputStream(tmp);
                return new Engine.Sink() {
                    public OutputStream out() { return o; }
                    public void commit() throws Exception { Files.move(tmp, p, StandardCopyOption.REPLACE_EXISTING); }
                    public void abort() { try { Files.delete(tmp); } catch (IOException x) { } }
                };
            }
            public void onState() { synchronized (last) { String s = e[0].state().toString(); if (!s.equals(last[0])) { last[0] = s; System.out.println(s); } } }
            public void onOffer(String p, int n) { }
        });
        e[0].start();
        BufferedReader r = new BufferedReader(new InputStreamReader(System.in, "UTF-8")); String l;
        while ((l = r.readLine()) != null) {
            String[] c = l.split("\t");
            if (c[0].equals("yes") || c[0].equals("no")) e[0].answer(e[0].state().getJSONObject("offer").getString("id"), c[0].equals("yes"));
            if (c[0].equals("cancel")) e[0].cancel(e[0].state().getJSONArray("transfers").getJSONObject(0).getString("id"));
            if (c[0].equals("send")) { List<Engine.Source> fs = new ArrayList<>();
                for (int i = 2; i < c.length; i++) { File f = new File(c[i]); fs.add(new Engine.Source() {
                    public String name() { return f.getName(); } public long size() { return f.length(); }
                    public InputStream open() throws Exception { return new FileInputStream(f); } }); }
                e[0].sendToPeer(c[1], fs); }
            if (c[0].equals("quit")) { e[0].stop(); Thread.sleep(300); System.exit(0); }
        }
    }
}
