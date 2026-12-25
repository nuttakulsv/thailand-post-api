// Package thailandpost tracks parcels with the official Thailand Post API.
package thailandpost

import (
	"bytes"
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

// Phase is what a status code means for your program.
type Phase string

const (
	Accepted       Phase = "accepted"
	InTransit      Phase = "in_transit"
	OutForDelivery Phase = "out_for_delivery"
	FailedAttempt  Phase = "failed_attempt"
	Delivered      Phase = "delivered"
	Unknown        Phase = "unknown"
)

// Language of the descriptions.
type Language string

const (
	Thai    Language = "TH"
	English Language = "EN"
	Chinese Language = "CN"
)

// Test for these with errors.Is.
var (
	ErrInvalidInput = errors.New("invalid input")
	ErrUnauthorized = errors.New("unauthorized")
	ErrOverQuota    = errors.New("over quota")
	ErrRejected     = errors.New("rejected by Thailand Post")
	ErrUnreachable  = errors.New("could not reach Thailand Post")
)

// Contact is an officer or a post office. Fields are empty when Thailand Post does not say.
type Contact struct{ Name, Tel string }

// Event is one step of a parcel's journey.
type Event struct {
	Barcode     string
	Code        string // Thailand Post's own code, such as "501"
	Phase       Phase
	Description string
	Detail      string
	At          time.Time // zero if missing
	Location    string
	Postcode    string
	Receiver    string // only on the delivery event
	Signature   string // link to the picture of the signature
	Officer     Contact
	Office      Contact
}

// Quota is counted per day.
type Quota struct{ Used, Limit int }

// Client is safe for concurrent use. Create it with New, and share one: it keeps the login and the call rate.
type Client struct {
	// BaseURL and WebhookURL can point at the mock, http://localhost:9500. Set them before the first call.
	BaseURL    string
	WebhookURL string
	HTTP       *http.Client

	key         string
	track, hook login
	mu          sync.Mutex
	calls       []time.Time
}

type login struct {
	busy    chan struct{} // a lock that gives up when the caller's context does
	token   string
	expires time.Time
}

// New takes the key from track.thailandpost.co.th/dashboard.
func New(apiKey string) *Client {
	c := &Client{
		BaseURL:    "https://trackapi.thailandpost.co.th",
		WebhookURL: "https://trackwebhook.thailandpost.co.th",
		HTTP: &http.Client{
			Timeout:       30 * time.Second,
			CheckRedirect: func(*http.Request, []*http.Request) error { return errors.New("unexpected redirect") },
		},
		key: apiKey,
	}
	c.track.busy, c.hook.busy = make(chan struct{}, 1), make(chan struct{}, 1)
	return c
}

// String keeps the key and the tokens out of logs.
func (c *Client) String() string { return "thailandpost.Client(" + c.BaseURL + ")" }

// GoString does the same for %#v.
func (c *Client) GoString() string { return c.String() }

var (
	s10     = regexp.MustCompile(`^[A-Z]{2}\d{9}[A-Z]{2}$`)
	header  = regexp.MustCompile(`^[\x21-\x7e]+$`)
	loose   = regexp.MustCompile(`^[A-Z0-9]{8,35}$`)
	weights = [8]int{8, 6, 4, 2, 3, 5, 9, 7}
)

// IsBarcode checks the format and the check digit of a barcode such as RC338848854TH. Good for catching typos in a form.
func IsBarcode(s string) bool {
	if !s10.MatchString(s) {
		return false
	}
	sum := 0
	for i, w := range weights {
		sum += w * int(s[i+2]-'0')
	}
	digit := 11 - sum%11
	switch digit {
	case 10:
		digit = 0
	case 11:
		digit = 5
	}
	return int(s[10]-'0') == digit
}

// PhaseOf translates a status code.
func PhaseOf(code string) Phase {
	switch {
	case code == "501":
		return Delivered
	case code == "401":
		return FailedAttempt
	case strings.HasPrefix(code, "3"):
		return OutForDelivery
	case strings.HasPrefix(code, "2"):
		return InTransit
	case strings.HasPrefix(code, "1"):
		return Accepted
	}
	return Unknown
}

// Track returns every event of up to 1,000 barcodes, oldest first. Each barcode uses one of the day's quota.
// A barcode that Thailand Post does not know yet has no events.
func (c *Client) Track(ctx context.Context, lang Language, barcodes ...string) (map[string][]Event, Quota, error) {
	list, err := checkBarcodes(barcodes)
	if err != nil {
		return nil, Quota{}, err
	}
	res, err := c.send(ctx, &c.track, c.BaseURL, "track", map[string]any{"status": "all", "language": lang, "barcode": list})
	if err != nil {
		return nil, Quota{}, err
	}
	found, err := objectOf[[]wireEvent](res.Items)
	if err != nil {
		return nil, Quota{}, err
	}
	out := make(map[string][]Event, len(list))
	for _, b := range list {
		out[b] = events(found[b])
	}
	return out, res.quota(), nil
}

// TrackReceipts returns every parcel on up to 10 receipts, by receipt number and then by barcode.
func (c *Client) TrackReceipts(ctx context.Context, lang Language, receipts ...string) (map[string]map[string][]Event, Quota, error) {
	list := unique(receipts)
	if len(list) == 0 || len(list) > 10 {
		return nil, Quota{}, fmt.Errorf("%w: send 1 to 10 receipt numbers", ErrInvalidInput)
	}
	res, err := c.send(ctx, &c.track, c.BaseURL, "receipt/track", map[string]any{"status": "all", "language": lang, "receiptNo": list})
	if err != nil {
		return nil, Quota{}, err
	}
	found, err := objectOf[json.RawMessage](res.Receipts)
	if err != nil {
		return nil, Quota{}, err
	}
	out := make(map[string]map[string][]Event, len(list))
	for _, r := range list {
		out[r] = map[string][]Event{}
		if found[r] == nil {
			continue
		}
		parcels, err := objectOf[[]wireEvent](found[r])
		if err != nil {
			return nil, Quota{}, err
		}
		for b, e := range parcels {
			out[r][b] = events(e)
		}
	}
	return out, res.quota(), nil
}

// Subscribe asks Thailand Post to call your webhook when these parcels move, and returns the barcodes it accepted.
// With previous, it also sends what has already happened, and that costs twice the quota.
func (c *Client) Subscribe(ctx context.Context, lang Language, previous bool, barcodes ...string) ([]string, Quota, error) {
	list, err := checkBarcodes(barcodes)
	if err != nil {
		return nil, Quota{}, err
	}
	res, err := c.send(ctx, &c.hook, c.WebhookURL, "hook", map[string]any{"status": "all", "language": lang, "barcode": list, "req_previous_status": previous})
	if err != nil {
		return nil, Quota{}, err
	}
	var items []struct {
		Barcode string `json:"barcode"`
		Status  bool   `json:"status"`
	}
	if len(res.Items) > 0 {
		if err := json.Unmarshal(res.Items, &items); err != nil {
			return nil, Quota{}, fmt.Errorf("%w: %v", ErrRejected, err)
		}
	}
	var ok []string
	for _, i := range items {
		if i.Status {
			ok = append(ok, i.Barcode)
		}
	}
	return ok, res.quota(), nil
}

// ReadWebhook checks a call from Thailand Post and returns the events in it.
// webhookKey is the one you typed in when you registered the webhook URL.
func ReadWebhook(r *http.Request, webhookKey string) ([]Event, error) {
	if webhookKey == "" {
		return nil, fmt.Errorf("%w: webhookKey is missing", ErrInvalidInput)
	}
	got, want := sha256.Sum256([]byte(r.Header.Get("Authorization"))), sha256.Sum256([]byte("Bearer "+webhookKey))
	if subtle.ConstantTimeCompare(got[:], want[:]) != 1 {
		return nil, fmt.Errorf("%w: the webhook key is wrong", ErrUnauthorized)
	}
	var body struct {
		Items []wireEvent `json:"items"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 10<<20)).Decode(&body); err != nil {
		return nil, fmt.Errorf("%w: the webhook body is not JSON: %v", ErrInvalidInput, err)
	}
	if body.Items == nil {
		return nil, fmt.Errorf("%w: the webhook body has no items", ErrInvalidInput)
	}
	out := make([]Event, len(body.Items))
	for i, e := range body.Items {
		out[i] = e.event()
	}
	return out, nil
}

type response struct {
	Items    json.RawMessage `json:"items"`
	Receipts json.RawMessage `json:"receipts"`
	Count    *struct {
		Used  int `json:"count_number"`
		Limit int `json:"track_count_limit"`
	} `json:"track_count"`
}

var errUnexpected = fmt.Errorf("%w: an answer this library does not understand", ErrRejected)

func (r response) quota() Quota { return Quota{r.Count.Used, r.Count.Limit} }

func (c *Client) send(ctx context.Context, l *login, base, path string, body any) (response, error) {
	raw, err := json.Marshal(body)
	if err != nil {
		return response{}, err
	}
	base = strings.TrimRight(base, "/") + "/post/api/v1/"
	for attempt := 0; ; attempt++ {
		token, err := c.login(ctx, l, base)
		if err != nil {
			return response{}, err
		}
		var answer struct {
			Status   bool            `json:"status"`
			Message  string          `json:"message"`
			Response json.RawMessage `json:"response"`
		}
		err = c.post(ctx, base+path, token, raw, &answer)
		if errors.Is(err, ErrUnauthorized) {
			// The token can be withdrawn before it expires, so get a new one, once.
			l.busy <- struct{}{}
			if l.token == token {
				l.token = ""
			}
			<-l.busy
			if attempt == 0 {
				continue
			}
		}
		if err != nil {
			return response{}, err
		}
		if !answer.Status {
			return response{}, fmt.Errorf("%w: %s", ErrRejected, answer.Message)
		}
		var res response
		if err := json.Unmarshal(answer.Response, &res); err != nil {
			return response{}, fmt.Errorf("%w: %v", errUnexpected, err)
		}
		// Without this, a change on their side would look like parcels that do not exist.
		if res.Count == nil {
			return response{}, errUnexpected
		}
		return res, nil
	}
}

// login holds the lock during the request, so that calls that arrive together share one login.
func (c *Client) login(ctx context.Context, l *login, base string) (string, error) {
	select {
	case l.busy <- struct{}{}:
		defer func() { <-l.busy }()
	case <-ctx.Done():
		return "", ctx.Err()
	}
	if l.token != "" && time.Until(l.expires) > time.Minute {
		return l.token, nil
	}
	if !header.MatchString(c.key) {
		return "", fmt.Errorf("%w: the API key is missing, or has spaces or line breaks in it", ErrInvalidInput)
	}
	var answer struct{ Token, Expire, Message string }
	if err := c.post(ctx, base+"authenticate/token", c.key, nil, &answer); err != nil {
		return "", err
	}
	if answer.Token == "" {
		return "", fmt.Errorf("%w: %s", ErrUnauthorized, answer.Message)
	}
	expires, err := time.Parse("2006-01-02 15:04:05Z07:00", answer.Expire)
	if err != nil {
		expires = time.Now().Add(time.Hour)
	}
	l.token, l.expires = answer.Token, expires
	return l.token, nil
}

func (c *Client) post(ctx context.Context, url, token string, body []byte, out any) error {
	if err := c.pace(ctx); err != nil {
		return err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, url, bytes.NewReader(body))
	if err != nil {
		return err
	}
	req.Header.Set("Authorization", "Token "+token)
	req.Header.Set("Content-Type", "application/json")
	res, err := c.HTTP.Do(req)
	if err != nil {
		return fmt.Errorf("%w: %w", ErrUnreachable, err)
	}
	defer res.Body.Close()
	raw, err := io.ReadAll(io.LimitReader(res.Body, 64<<20))
	if err != nil {
		return fmt.Errorf("%w: %w", ErrUnreachable, err)
	}
	var e struct {
		Message string `json:"message"`
	}
	_ = json.Unmarshal(raw, &e)
	if e.Message == "" {
		e.Message = "HTTP " + strconv.Itoa(res.StatusCode)
	}
	switch {
	// Going over the limit is answered with either 429 or 200.
	case res.StatusCode == http.StatusTooManyRequests, strings.Contains(strings.ToLower(e.Message), "over quota"):
		return fmt.Errorf("%w: %s", ErrOverQuota, e.Message)
	case res.StatusCode == http.StatusUnauthorized, res.StatusCode == http.StatusForbidden:
		return fmt.Errorf("%w: %s", ErrUnauthorized, e.Message)
	case res.StatusCode >= 500:
		return fmt.Errorf("%w: %s", ErrUnreachable, e.Message)
	case res.StatusCode != http.StatusOK:
		return fmt.Errorf("%w: %s", ErrRejected, e.Message)
	}
	if err := json.Unmarshal(raw, out); err != nil {
		return fmt.Errorf("%w: a page instead of data, it may be down for maintenance: %v", ErrUnreachable, err)
	}
	return nil
}

// Thailand Post blocks a caller for 30 seconds after 15 calls in 3 seconds. Less than half of that,
// because a delayed batch can arrive together with the next one.
func (c *Client) pace(ctx context.Context) error {
	const calls, window = 7, 3 * time.Second
	for {
		c.mu.Lock()
		now := time.Now()
		for len(c.calls) > 0 && now.Sub(c.calls[0]) >= window {
			c.calls = c.calls[1:]
		}
		if len(c.calls) < calls {
			c.calls = append(c.calls, now)
			c.mu.Unlock()
			return nil
		}
		wait := window - now.Sub(c.calls[0]) + 5*time.Millisecond
		c.mu.Unlock()
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(wait):
		}
	}
}

func checkBarcodes(in []string) ([]string, error) {
	list := unique(in)
	for _, b := range list {
		// The check digit is left to IsBarcode, so that an unusual but real barcode can still be asked for.
		if !loose.MatchString(b) {
			return nil, fmt.Errorf("%w: not a valid barcode: %q", ErrInvalidInput, b)
		}
	}
	if len(list) == 0 || len(list) > 1000 {
		return nil, fmt.Errorf("%w: send 1 to 1000 barcodes", ErrInvalidInput)
	}
	return list, nil
}

func unique(in []string) []string {
	seen := map[string]bool{}
	var out []string
	for _, s := range in {
		s = strings.ToUpper(strings.TrimSpace(s))
		if s != "" && !seen[s] {
			seen[s] = true
			out = append(out, s)
		}
	}
	return out
}

// objectOf reads a JSON object. Thailand Post sends [] when an object is empty.
func objectOf[T any](raw json.RawMessage) (map[string]T, error) {
	var empty []json.RawMessage
	if json.Unmarshal(raw, &empty) == nil && empty != nil && len(empty) == 0 {
		return nil, nil
	}
	var out map[string]T
	if err := json.Unmarshal(raw, &out); err != nil || out == nil {
		return nil, errUnexpected
	}
	return out, nil
}

// text accepts a string, a number or null.
type text string

func (t *text) UnmarshalJSON(b []byte) error {
	var s string
	if json.Unmarshal(b, &s) != nil && string(b) != "null" {
		s = string(b)
	}
	*t = text(s)
	return nil
}

type wireEvent struct {
	Barcode     text `json:"barcode"`
	Status      text `json:"status"`
	Description text `json:"status_description"`
	Date        text `json:"status_date"`
	Detail      text `json:"statusDetail"`
	Location    text `json:"location"`
	Postcode    text `json:"postcode"`
	Receiver    text `json:"receiver_name"`
	Signature   text `json:"signature"`
	OfficerName text `json:"delivery_officer_name"`
	OfficerTel  text `json:"delivery_officer_tel"`
	OfficeName  text `json:"office_name"`
	OfficeTel   text `json:"office_tel"`
}

func (e wireEvent) event() Event {
	return Event{
		Barcode: string(e.Barcode), Code: string(e.Status), Phase: PhaseOf(string(e.Status)),
		Description: string(e.Description), Detail: strings.TrimSpace(string(e.Detail)), At: parseDate(string(e.Date)),
		Location: string(e.Location), Postcode: string(e.Postcode), Receiver: string(e.Receiver), Signature: string(e.Signature),
		Officer: Contact{string(e.OfficerName), string(e.OfficerTel)}, Office: Contact{string(e.OfficeName), string(e.OfficeTel)},
	}
}

func events(in []wireEvent) []Event {
	out := make([]Event, len(in))
	for i, e := range in {
		out[i] = e.event()
	}
	sort.SliceStable(out, func(a, b int) bool { return out[a].At.Before(out[b].At) })
	return out
}

var date = regexp.MustCompile(`^(\d{1,2}/\d{1,2}/)(\d{4})( .+)$`)

// parseDate reads "19/07/2562 18:12:26+07:00". The year may be Buddhist or not, and seconds may be missing.
func parseDate(s string) time.Time {
	m := date.FindStringSubmatch(strings.TrimSpace(s))
	if m == nil {
		return time.Time{}
	}
	year, _ := strconv.Atoi(m[2])
	if year > 2400 {
		year -= 543
	}
	s = m[1] + strconv.Itoa(year) + m[3]
	for _, layout := range []string{"2/1/2006 15:04:05Z07:00", "2/1/2006 15:04Z07:00"} {
		if t, err := time.Parse(layout, s); err == nil {
			return t
		}
	}
	for _, layout := range []string{"2/1/2006 15:04:05", "2/1/2006 15:04"} {
		if t, err := time.ParseInLocation(layout, s, time.FixedZone("ICT", 7*3600)); err == nil {
			return t
		}
	}
	return time.Time{}
}
