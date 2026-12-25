package io.github.nuttakulsv.thailandpost;

import static io.github.nuttakulsv.thailandpost.ThailandPostException.Code.*;

import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.MissingNode;
import java.io.IOException;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.time.DateTimeException;
import java.time.Duration;
import java.time.Instant;
import java.time.LocalDateTime;
import java.time.OffsetDateTime;
import java.time.ZoneOffset;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collection;
import java.util.Comparator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.Flow;
import java.util.concurrent.TimeUnit;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/** Tracks parcels with the official Thailand Post API. Safe to share between threads, and one per API key is best. */
public final class ThailandPost {
    /** What a status code means for your program. */
    public enum Phase { ACCEPTED, IN_TRANSIT, OUT_FOR_DELIVERY, FAILED_ATTEMPT, DELIVERED, UNKNOWN }

    public enum Language { TH, EN, CN }

    /** An officer or a post office. Fields are null when Thailand Post does not say. */
    public record Contact(String name, String tel) {}

    /**
     * One step of a parcel's journey.
     *
     * @param code Thailand Post's own code, such as "501"
     * @param at null if missing
     * @param receiver only on the delivery event, otherwise null
     * @param signature link to the picture of the signature, or null
     */
    public record Event(String barcode, String code, Phase phase, String description, String detail, Instant at,
            String location, String postcode, String receiver, String signature, Contact officer, Contact office) {}

    /** Counted per day. */
    public record Quota(int used, int limit) {}

    /** Oldest event first. An empty list means Thailand Post knows nothing about the barcode yet. */
    public record TrackResult(Map<String, List<Event>> items, Quota quota) {}

    /** By receipt number and then by barcode. */
    public record ReceiptResult(Map<String, Map<String, List<Event>>> receipts, Quota quota) {}

    public record Subscription(List<String> accepted, List<String> refused, Quota quota) {}

    private static final ObjectMapper JSON = new ObjectMapper();
    private static final Pattern S10 = Pattern.compile("[A-Z]{2}\\d{9}[A-Z]{2}");
    private static final Pattern LOOSE = Pattern.compile("[A-Z0-9]{8,35}");
    private static final Pattern DATE = Pattern.compile("(\\d{1,2})/(\\d{1,2})/(\\d{4}) (\\d{2}):(\\d{2})(?::(\\d{2}))?([+-]\\d{2}:\\d{2})?");
    private static final int[] WEIGHTS = {8, 6, 4, 2, 3, 5, 9, 7};
    // Thailand Post blocks a caller for 30 seconds after 15 calls in 3 seconds. Less than half of that,
    // because a delayed batch can arrive together with the next one.
    private static final int CALLS = 7;
    private static final long WINDOW_NANOS = 3_000_000_000L;

    private final String key;
    private final Endpoint track;
    private final Endpoint hook;
    private final HttpClient http = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(10)).build();
    Duration timeout = Duration.ofSeconds(30); // shorter in tests
    private final ArrayDeque<Long> calls = new ArrayDeque<>();

    private static final class Endpoint {
        final String url;
        String token;
        Instant expires = Instant.MIN;

        Endpoint(String base) {
            url = base.replaceAll("/+$", "") + "/post/api/v1/";
        }
    }

    /** @param apiKey the key from track.thailandpost.co.th/dashboard */
    public ThailandPost(String apiKey) {
        this(apiKey, "https://trackapi.thailandpost.co.th", "https://trackwebhook.thailandpost.co.th");
    }

    /** For the mock, pass http://localhost:9500 twice. */
    public ThailandPost(String apiKey, String baseUrl, String webhookUrl) {
        // Checked here, because HttpRequest would repeat a malformed key in its error message.
        if (apiKey == null || !apiKey.matches("[\\x21-\\x7e]+")) throw new ThailandPostException(INVALID_INPUT, "apiKey is missing, or has spaces or line breaks in it");
        key = apiKey;
        track = new Endpoint(baseUrl);
        hook = new Endpoint(webhookUrl);
    }

    /** Checks the format and the check digit of a barcode such as RC338848854TH. Good for catching typos in a form. */
    public static boolean isBarcode(String s) {
        if (s == null || !S10.matcher(s).matches()) return false;
        int sum = 0;
        for (int i = 0; i < 8; i++) sum += WEIGHTS[i] * (s.charAt(i + 2) - '0');
        int digit = 11 - sum % 11;
        return s.charAt(10) - '0' == (digit == 10 ? 0 : digit == 11 ? 5 : digit);
    }

    public static Phase phaseOf(String code) {
        if (code.equals("501")) return Phase.DELIVERED;
        if (code.equals("401")) return Phase.FAILED_ATTEMPT;
        if (code.startsWith("3")) return Phase.OUT_FOR_DELIVERY;
        if (code.startsWith("2")) return Phase.IN_TRANSIT;
        if (code.startsWith("1")) return Phase.ACCEPTED;
        return Phase.UNKNOWN;
    }

    public TrackResult track(String... barcodes) {
        return track(Arrays.asList(barcodes), Language.TH);
    }

    /** Every event of up to 1,000 barcodes. Each barcode uses one of the day's quota. */
    public TrackResult track(Collection<String> barcodes, Language language) {
        List<String> list = checkBarcodes(barcodes);
        JsonNode res = send(track, "track", Map.of("status", "all", "language", language, "barcode", list));
        Map<String, List<Event>> items = new LinkedHashMap<>();
        for (String b : list) items.put(b, events(mapOf(res.path("items")).path(b)));
        return new TrackResult(items, quota(res));
    }

    /** Every parcel on up to 10 receipts. */
    public ReceiptResult trackReceipts(Collection<String> receipts, Language language) {
        List<String> list = unique(receipts);
        if (list.isEmpty() || list.size() > 10) throw new ThailandPostException(INVALID_INPUT, "send 1 to 10 receipt numbers");
        JsonNode res = send(track, "receipt/track", Map.of("status", "all", "language", language, "receiptNo", list));
        Map<String, Map<String, List<Event>>> found = new LinkedHashMap<>();
        for (String r : list) {
            Map<String, List<Event>> parcels = new LinkedHashMap<>();
            JsonNode receipt = mapOf(res.path("receipts")).path(r);
            if (!receipt.isMissingNode()) mapOf(receipt).fields().forEachRemaining(e -> parcels.put(e.getKey(), events(e.getValue())));
            found.put(r, parcels);
        }
        return new ReceiptResult(found, quota(res));
    }

    /**
     * Asks Thailand Post to call your webhook when these parcels move.
     *
     * @param previous also send what has already happened, at twice the quota
     */
    public Subscription subscribe(Collection<String> barcodes, Language language, boolean previous) {
        List<String> list = checkBarcodes(barcodes);
        JsonNode res = send(hook, "hook", Map.of("status", "all", "language", language, "barcode", list, "req_previous_status", previous));
        List<String> accepted = new ArrayList<>();
        for (JsonNode i : res.path("items")) if (i.path("status").asBoolean()) accepted.add(i.path("barcode").asText());
        return new Subscription(list.stream().filter(accepted::contains).toList(), list.stream().filter(b -> !accepted.contains(b)).toList(), quota(res));
    }

    /**
     * Checks a call from Thailand Post and returns the events in it.
     *
     * @param authorization the Authorization header, may be null
     * @param webhookKey the one you typed in when you registered the webhook URL
     */
    public static List<Event> readWebhook(String authorization, String body, String webhookKey) {
        if (webhookKey == null || webhookKey.isEmpty()) throw new ThailandPostException(INVALID_INPUT, "webhookKey is missing");
        byte[] got = (authorization == null ? "" : authorization).getBytes(StandardCharsets.UTF_8);
        if (!MessageDigest.isEqual(got, ("Bearer " + webhookKey).getBytes(StandardCharsets.UTF_8)))
            throw new ThailandPostException(UNAUTHORIZED, "the webhook key is wrong");
        JsonNode items;
        try {
            items = JSON.readTree(body).path("items");
        } catch (JsonProcessingException e) {
            throw new ThailandPostException(INVALID_INPUT, "the webhook body is not JSON", e);
        }
        if (!items.isArray()) throw new ThailandPostException(INVALID_INPUT, "the webhook body has no items");
        List<Event> out = new ArrayList<>();
        for (JsonNode i : items) out.add(event(i));
        return out;
    }

    private JsonNode send(Endpoint at, String path, Map<String, ?> body) {
        String raw;
        try {
            raw = JSON.writeValueAsString(body);
        } catch (JsonProcessingException e) {
            throw new IllegalStateException(e);
        }
        for (int attempt = 0; ; attempt++) {
            String token = login(at);
            JsonNode answer;
            try {
                answer = post(at.url + path, token, raw);
            } catch (ThailandPostException e) {
                if (e.code() != UNAUTHORIZED) throw e;
                // The token can be withdrawn before it expires, so get a new one, once.
                synchronized (at) {
                    if (token.equals(at.token)) at.token = null;
                }
                if (attempt == 0) continue;
                throw e;
            }
            if (!answer.path("status").asBoolean())
                throw new ThailandPostException(REJECTED, answer.path("message").asText("Thailand Post refused the request"));
            // Without this, a change on their side would look like parcels that do not exist.
            if (!answer.path("response").hasNonNull("track_count")) throw unexpected();
            return answer.path("response");
        }
    }

    private static ThailandPostException unexpected() {
        return new ThailandPostException(REJECTED, "Thailand Post sent an answer this library does not understand");
    }

    /** An object by barcode. PHP sends [] when it is empty. */
    private static JsonNode mapOf(JsonNode v) {
        if (!v.isObject() && !(v.isArray() && v.isEmpty())) throw unexpected();
        return v;
    }

    /** Holds the lock during the request, so that calls that arrive together share one login. */
    private String login(Endpoint at) {
        synchronized (at) {
            if (at.token != null && at.expires.isAfter(Instant.now().plusSeconds(60))) return at.token;
            JsonNode answer = post(at.url + "authenticate/token", key, "");
            String token = answer.path("token").asText("");
            if (token.isEmpty()) throw new ThailandPostException(UNAUTHORIZED, answer.path("message").asText("no token in the answer"));
            try {
                at.expires = OffsetDateTime.parse(answer.path("expire").asText("").replace(' ', 'T')).toInstant();
            } catch (DateTimeException e) {
                at.expires = Instant.now().plusSeconds(3600);
            }
            return at.token = token;
        }
    }

    private JsonNode post(String url, String token, String body) {
        HttpRequest req = HttpRequest.newBuilder(URI.create(url)).timeout(timeout)
                .header("Authorization", "Token " + token).header("Content-Type", "application/json")
                .POST(HttpRequest.BodyPublishers.ofString(body)).build();
        HttpResponse<String> res;
        try {
            pace();
            res = http.send(req, info -> new TimedBody(timeout));
        } catch (IOException e) {
            throw new ThailandPostException(UNREACHABLE, "could not reach Thailand Post", e);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            throw new ThailandPostException(UNREACHABLE, "interrupted", e);
        }
        JsonNode answer;
        try {
            answer = JSON.readTree(res.body());
        } catch (JsonProcessingException e) {
            answer = MissingNode.getInstance();
        }
        int status = res.statusCode();
        if (status == 200 && !answer.isObject())
            throw new ThailandPostException(UNREACHABLE, "Thailand Post sent a page instead of data, it may be down for maintenance");
        String message = answer.path("message").asText("HTTP " + status);
        // Going over the limit is answered with either 429 or 200.
        if (status == 429 || message.toLowerCase(Locale.ROOT).contains("over quota")) throw new ThailandPostException(OVER_QUOTA, message);
        if (status == 401 || status == 403) throw new ThailandPostException(UNAUTHORIZED, message);
        if (status != 200) throw new ThailandPostException(status >= 500 ? UNREACHABLE : REJECTED, message);
        return answer;
    }

    /**
     * A string body with a deadline, because the timeout of HttpRequest stops counting at the headers.
     * sendAsync().get(30s) looks simpler, but it finishes on the common pool and hangs when callers fill that pool.
     */
    private static final class TimedBody implements HttpResponse.BodySubscriber<String> {
        private final HttpResponse.BodySubscriber<String> body = HttpResponse.BodySubscribers.ofString(StandardCharsets.UTF_8);
        private final Duration timeout;
        private volatile Flow.Subscription subscription;

        TimedBody(Duration timeout) {
            this.timeout = timeout;
        }

        @Override
        public CompletionStage<String> getBody() {
            return body.getBody().toCompletableFuture().orTimeout(timeout.toMillis(), TimeUnit.MILLISECONDS).whenComplete((s, e) -> {
                if (e != null && subscription != null) subscription.cancel();
            });
        }

        @Override
        public void onSubscribe(Flow.Subscription s) {
            subscription = s;
            body.onSubscribe(s);
        }

        @Override
        public void onNext(List<ByteBuffer> item) {
            body.onNext(item);
        }

        @Override
        public void onError(Throwable e) {
            body.onError(e);
        }

        @Override
        public void onComplete() {
            body.onComplete();
        }
    }

    private void pace() throws InterruptedException {
        while (true) {
            long wait;
            synchronized (calls) {
                long now = System.nanoTime();
                while (!calls.isEmpty() && now - calls.peekFirst() >= WINDOW_NANOS) calls.pollFirst();
                if (calls.size() < CALLS) {
                    calls.addLast(now);
                    return;
                }
                wait = WINDOW_NANOS - (now - calls.peekFirst());
            }
            Thread.sleep(wait / 1_000_000 + 5);
        }
    }

    private static List<String> checkBarcodes(Collection<String> in) {
        List<String> list = unique(in);
        // The check digit is left to isBarcode(), so that an unusual but real barcode can still be asked for.
        for (String b : list) if (!LOOSE.matcher(b).matches()) throw new ThailandPostException(INVALID_INPUT, "not a valid barcode: " + b);
        if (list.isEmpty() || list.size() > 1000) throw new ThailandPostException(INVALID_INPUT, "send 1 to 1000 barcodes");
        return list;
    }

    private static List<String> unique(Collection<String> in) {
        return in.stream().map(s -> s.strip().toUpperCase(Locale.ROOT)).filter(s -> !s.isEmpty()).distinct().toList();
    }

    private static Quota quota(JsonNode res) {
        JsonNode q = res.path("track_count");
        return new Quota(q.path("count_number").asInt(), q.path("track_count_limit").asInt());
    }

    private static List<Event> events(JsonNode list) {
        List<Event> out = new ArrayList<>();
        if (list.isArray()) for (JsonNode e : list) out.add(event(e));
        out.sort(Comparator.comparing(Event::at, Comparator.nullsFirst(Comparator.naturalOrder())));
        return out;
    }

    private static Event event(JsonNode e) {
        String code = e.path("status").asText("");
        return new Event(e.path("barcode").asText(""), code, phaseOf(code), orEmpty(text(e, "status_description")), orEmpty(text(e, "statusDetail")).strip(),
                parseDate(text(e, "status_date")), orEmpty(text(e, "location")), orEmpty(text(e, "postcode")), text(e, "receiver_name"), text(e, "signature"),
                new Contact(text(e, "delivery_officer_name"), text(e, "delivery_officer_tel")), new Contact(text(e, "office_name"), text(e, "office_tel")));
    }

    private static String text(JsonNode e, String name) {
        JsonNode v = e.path(name);
        return v.isNull() || v.asText("").isEmpty() ? null : v.asText();
    }

    private static String orEmpty(String s) {
        return s == null ? "" : s;
    }

    /** Reads "19/07/2562 18:12:26+07:00". The year may be Buddhist or not, and seconds may be missing. */
    static Instant parseDate(String s) {
        Matcher m = DATE.matcher(s == null ? "" : s.strip());
        if (!m.matches()) return null;
        int year = Integer.parseInt(m.group(3));
        try {
            return LocalDateTime.of(year > 2400 ? year - 543 : year, Integer.parseInt(m.group(2)), Integer.parseInt(m.group(1)),
                    Integer.parseInt(m.group(4)), Integer.parseInt(m.group(5)), m.group(6) == null ? 0 : Integer.parseInt(m.group(6)))
                    .toInstant(ZoneOffset.of(m.group(7) == null ? "+07:00" : m.group(7)));
        } catch (DateTimeException e) {
            return null;
        }
    }
}
