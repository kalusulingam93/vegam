package app.vegam.core;
import java.io.*; import java.nio.file.*; import java.util.*;
/** Runs the Android engine on a computer. Commands on stdin: send PEER FILE.. | yes | no | cancel | quit */
public class Peer {
    public static void main(String[] a) throws Exception {
        Path dir = Paths.get(a[0]); Files.createDirectories(dir);
        Engine[] e = new Engine[1]; String[] last = {""};
        e[0] = new Engine("j", "Phone", "android", new Engine.Host() {
            Engine.Sink open(Path p) throws Exception {
                OutputStream o = Files.newOutputStream(p, StandardOpenOption.CREATE, StandardOpenOption.APPEND);
                return new Engine.Sink() {
                    public OutputStream out() { return o; }
                    public String token() { return p.toString(); }
                    public void commit() throws Exception { Files.move(p, Paths.get(p.toString().replaceAll("\\.part$", "")), StandardCopyOption.REPLACE_EXISTING); }
                };
            }
            public Engine.Sink create(String[] parts, long size) throws Exception {
                Path p = dir.resolve(String.join("/", parts)); Files.createDirectories(p.getParent()); return open(Paths.get(p + ".part"));
            }
            public Engine.Sink reopen(String t) throws Exception { return open(Paths.get(t)); }
            public long partSize(String t) { try { return Files.size(Paths.get(t)); } catch (IOException e) { return -1; } }
            public void discard(String t) { try { Files.deleteIfExists(Paths.get(t)); } catch (IOException e) { } }
            public String freeFolder(String n) { String r = n; for (int i = 1; Files.exists(dir.resolve(r)); i++) r = n + " (" + i + ")"; return r; }
            public String loadJournal() { try { return new String(Files.readAllBytes(Paths.get(a[0] + ".json")), "UTF-8"); } catch (IOException e) { return "{}"; } }
            public void saveJournal(String j) { try { Files.write(Paths.get(a[0] + ".json"), j.getBytes("UTF-8")); } catch (IOException e) { } }
            public void onState() { synchronized (last) { String s = e[0].state().toString(); if (!s.equals(last[0])) { last[0] = s; System.out.println(s); } } }
            public void onOffer(String p, int n) { }
            public void onReceived(String p, int n, boolean ok) { }
            public long freeSpace() { return Long.getLong("free", dir.toFile().getUsableSpace()); }
            public String loadPairs() { try { return new String(Files.readAllBytes(Paths.get(a[0] + "-pairs.json")), "UTF-8"); } catch (IOException e) { return "{}"; } }
            public void savePairs(String j) { try { Files.write(Paths.get(a[0] + "-pairs.json"), j.getBytes("UTF-8")); } catch (IOException e) { } }
        });
        e[0].start();
        BufferedReader r = new BufferedReader(new InputStreamReader(System.in, "UTF-8")); String l;
        while ((l = r.readLine()) != null) {
            String[] c = l.split("\t");
            if (c[0].equals("yes") || c[0].equals("no")) e[0].answer(e[0].state().getJSONObject("offer").getString("id"), c[0].equals("yes"));
            if (c[0].equals("cancel")) e[0].cancel(e[0].state().getJSONArray("transfers").getJSONObject(0).getString("id"));
            if (c[0].equals("confirm")) e[0].confirm(e[0].state().getJSONArray("transfers").getJSONObject(0).getString("id"));
            if (c[0].equals("forget")) e[0].forget(c[1]);
            if (c[0].equals("send") || c[0].equals("all")) { List<Engine.Source> fs = new ArrayList<>();
                for (int i = 2; i < c.length; i++) { File f = new File(c[i]); fs.add(new Engine.Source() {
                    public String name() { return f.getName(); } public long size() { return f.length(); } public long modified() { return f.lastModified(); }
                    public InputStream open() throws Exception { return new FileInputStream(f); } }); }
                if (c[0].equals("all")) e[0].sendToAll(fs); else e[0].sendToPeer(c[1], fs); }
            if (c[0].equals("quit")) { e[0].stop(); Thread.sleep(300); System.exit(0); }
        }
    }
}
