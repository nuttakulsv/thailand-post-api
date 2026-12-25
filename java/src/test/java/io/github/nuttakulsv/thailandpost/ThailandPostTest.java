package io.github.nuttakulsv.thailandpost;

import static io.github.nuttakulsv.thailandpost.ThailandPostException.Code.*;
import static org.junit.jupiter.api.Assertions.*;

import com.sun.net.httpserver.HttpServer;
import io.github.nuttakulsv.thailandpost.ThailandPost.Language;
import io.github.nuttakulsv.thailandpost.ThailandPost.Phase;
import java.io.BufferedReader;
import java.io.IOException;
import java.io.InputStreamReader;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.stream.IntStream;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.function.Executable;

class ThailandPostTest {
    static final String DELIVERED = barcode("00000004");
    final List<Runnable> cleanup = new ArrayList<>();

    @AfterEach
    void stop() {
        cleanup.forEach(Runnable::run);
    }

    /** Starts the same mock server that the TypeScript tests use. It needs Node 24. */
    String mock(String webhook, int limit) throws IOException {
        Process p = new ProcessBuilder("node", "-e", "import('../src/mock.ts').then(m => { const s = m.createMock({ webhook: '" + webhook
                + "' || undefined, webhookKey: 'secret', limit: " + limit + " }); s.listen(0, '127.0.0.1', () => console.log('http://127.0.0.1:' + s.address().port)) })")
                .redirectError(ProcessBuilder.Redirect.INHERIT).start();
        cleanup.add(p::destroy);
        return new BufferedReader(new InputStreamReader(p.getInputStream())).readLine();
    }

    static ThailandPost at(String key, String url) {
        return new ThailandPost(key, url, url);
    }

    static String barcode(String digits) {
        return IntStream.range(0, 10).mapToObj(i -> "EB" + digits + i + "TH").filter(ThailandPost::isBarcode).findFirst().orElseThrow();
    }

    static void fails(ThailandPostException.Code code, Executable call) {
        assertEquals(code, assertThrows(ThailandPostException.class, call).code());
    }

    @Test
    void checkDigit() {
        for (String s : List.of("RC338848854TH", "ED852942182TH", "ET180232600TH", "EF023395845TH")) assertTrue(ThailandPost.isBarcode(s), s);
        for (String s : List.of("RC338848855TH", "RC383848854TH", "rc338848854th", "RC33884885TH", "", "RC338848854TH\n")) assertFalse(ThailandPost.isBarcode(s), s);
    }

    @Test
    void dates() {
        assertEquals("2019-07-19T11:12:26Z", ThailandPost.parseDate("19/07/2562 18:12:26+07:00").toString());
        assertEquals("2019-07-19T11:12:26Z", ThailandPost.parseDate("19/07/2019 18:12:26+07:00").toString());
        assertEquals("2019-09-10T03:17:00Z", ThailandPost.parseDate("10/09/2562 10:17+07:00").toString());
        assertEquals("2024-02-28T17:30:00Z", ThailandPost.parseDate("29/02/2567 00:30:00+07:00").toString());
        assertNull(ThailandPost.parseDate("45/13/2562 10:00:00+07:00"));
        assertNull(ThailandPost.parseDate(null));
        assertNull(ThailandPost.parseDate("29/02/2566 10:00:00+07:00"));
        assertEquals("2019-09-10T03:17:00Z", ThailandPost.parseDate("10/09/2562 10:17").toString());
    }

    @Test
    void track() throws Exception {
        ThailandPost post = at("key", mock("", 1500));
        String missing = barcode("00000000");
        var result = post.track(DELIVERED.toLowerCase(), missing, DELIVERED);
        var events = result.items().get(DELIVERED);
        assertEquals(List.of(Phase.ACCEPTED, Phase.IN_TRANSIT, Phase.OUT_FOR_DELIVERY, Phase.DELIVERED), events.stream().map(ThailandPost.Event::phase).toList());
        assertEquals("สมชาย/ผู้รับรับเอง", events.get(3).receiver());
        assertNull(events.get(0).receiver());
        assertEquals(List.of(), result.items().get(missing));
        assertEquals(new ThailandPost.Quota(2, 1500), result.quota());
        assertEquals(4, post.trackReceipts(List.of("361101377131"), Language.TH).receipts().get("361101377131").get("EB000000045TH").size());
        fails(INVALID_INPUT, () -> post.track("ส่งด่วน"));
        fails(INVALID_INPUT, () -> post.track());
    }

    @Test
    void errors() throws Exception {
        String url = mock("", 1);
        fails(UNAUTHORIZED, () -> at("bad-key", url).track(DELIVERED));
        ThailandPost post = at("key", url);
        post.track(DELIVERED);
        fails(OVER_QUOTA, () -> post.track(DELIVERED));
        fails(UNREACHABLE, () -> at("key", "http://127.0.0.1:1").track(DELIVERED));
    }

    @Test
    void login() throws Exception {
        AtomicInteger logins = new AtomicInteger();
        AtomicBoolean withdrawn = new AtomicBoolean();
        HttpServer s = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        s.createContext("/", x -> {
            boolean login = x.getRequestURI().getPath().endsWith("/authenticate/token");
            boolean refused = !login && withdrawn.get() && x.getRequestHeaders().getFirst("Authorization").equals("Token t1");
            byte[] body = (login ? "{\"token\":\"t" + logins.incrementAndGet() + "\",\"expire\":\"2999-01-01 00:00:00+07:00\"}"
                    : refused ? "{}" : "{\"status\":true,\"response\":{\"items\":[],\"track_count\":{}}}").getBytes(StandardCharsets.UTF_8);
            x.sendResponseHeaders(refused ? 401 : 200, body.length);
            x.getResponseBody().write(body);
            x.close();
        });
        s.start();
        cleanup.add(() -> s.stop(0));
        ThailandPost post = at("key", "http://127.0.0.1:" + s.getAddress().getPort());
        IntStream.range(0, 3).parallel().forEach(i -> post.track(DELIVERED));
        assertEquals(1, logins.get());
        withdrawn.set(true);
        assertEquals(List.of(), post.track(DELIVERED).items().get(DELIVERED));
        assertEquals(2, logins.get());
    }

    @Test
    void strangeAnswers() throws Exception {
        String[] answer = {""};
        HttpServer s = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        s.createContext("/", x -> {
            byte[] body = (x.getRequestURI().getPath().endsWith("/authenticate/token") ? "{\"token\":\"t\",\"expire\":\"2999-01-01 00:00:00+07:00\"}" : answer[0]).getBytes(StandardCharsets.UTF_8);
            x.sendResponseHeaders(200, body.length);
            x.getResponseBody().write(body);
            x.close();
        });
        s.start();
        cleanup.add(() -> s.stop(0));
        ThailandPost post = at("key", "http://127.0.0.1:" + s.getAddress().getPort());
        answer[0] = "{\"status\":true,\"response\":{}}";
        fails(REJECTED, () -> post.track(DELIVERED));
        answer[0] = "{\"status\":true,\"response\":{\"items\":[1],\"track_count\":{}}}";
        fails(REJECTED, () -> post.track(DELIVERED));
        answer[0] = "<html>maintenance";
        fails(UNREACHABLE, () -> post.track(DELIVERED));
        var e = assertThrows(ThailandPostException.class, () -> new ThailandPost("secret\nkey"));
        assertFalse(e.toString().contains("secret"));
    }

    @Test
    void stalledBody() throws Exception {
        HttpServer s = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        s.createContext("/", x -> {
            x.sendResponseHeaders(200, 100);
            x.getResponseBody().write('{');
            x.getResponseBody().flush(); // and never the rest
        });
        s.start();
        cleanup.add(() -> s.stop(0));
        ThailandPost post = at("key", "http://127.0.0.1:" + s.getAddress().getPort());
        post.timeout = java.time.Duration.ofMillis(500);
        assertTimeoutPreemptively(java.time.Duration.ofSeconds(5), () -> fails(UNREACHABLE, () -> post.track(DELIVERED)));
    }

    @Test
    void rateLimit() throws Exception {
        ThailandPost post = at("key", mock("", 1500));
        var all = IntStream.range(0, 15).mapToObj(i -> CompletableFuture.runAsync(() -> post.track(DELIVERED))).toList();
        for (var f : all) f.get(10, TimeUnit.SECONDS);
    }

    @Test
    void webhook() throws Exception {
        CompletableFuture<String[]> arrived = new CompletableFuture<>();
        HttpServer s = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        s.createContext("/", x -> {
            arrived.complete(new String[] {x.getRequestHeaders().getFirst("Authorization"), new String(x.getRequestBody().readAllBytes(), StandardCharsets.UTF_8)});
            x.sendResponseHeaders(200, -1);
            x.close();
        });
        s.start();
        cleanup.add(() -> s.stop(0));
        var sub = at("key", mock("http://127.0.0.1:" + s.getAddress().getPort(), 1500)).subscribe(List.of(DELIVERED), Language.TH, false);
        assertEquals(List.of(DELIVERED), sub.accepted());
        String[] call = arrived.get(5, TimeUnit.SECONDS);
        assertEquals(Phase.DELIVERED, ThailandPost.readWebhook(call[0], call[1], "secret").get(0).phase());
        fails(UNAUTHORIZED, () -> ThailandPost.readWebhook(call[0], call[1], "other"));
        fails(UNAUTHORIZED, () -> ThailandPost.readWebhook(null, call[1], "secret"));
        fails(INVALID_INPUT, () -> ThailandPost.readWebhook(call[0], call[1], "")); // a forgotten setting must not let everyone in
        fails(INVALID_INPUT, () -> ThailandPost.readWebhook(call[0], "{}", "secret"));
    }
}
