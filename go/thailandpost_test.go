package thailandpost

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

var ctx = context.Background()

// mock starts the same mock server that the TypeScript tests use. It needs Node 24.
func mock(t *testing.T, env ...string) *Client {
	t.Helper()
	cmd := exec.Command("node", "-e", `import('../src/mock.ts').then(m => { const s = m.createMock({ webhook: process.env.WEBHOOK, webhookKey: 'secret', limit: Number(process.env.LIMIT || 1500) }); s.listen(0, '127.0.0.1', () => console.log('http://127.0.0.1:' + s.address().port)) })`)
	cmd.Env = append(os.Environ(), env...)
	cmd.Stderr = os.Stderr
	out, err := cmd.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = cmd.Process.Kill(); _ = cmd.Wait() })
	line, err := bufio.NewReader(out).ReadString('\n')
	if err != nil {
		t.Fatal(err)
	}
	return at("key", strings.TrimSpace(line))
}

func at(key, url string) *Client {
	c := New(key)
	c.BaseURL, c.WebhookURL = url, url
	return c
}

func barcode(digits string) string {
	for i := 0; i < 10; i++ {
		if b := fmt.Sprintf("EB%s%dTH", digits, i); IsBarcode(b) {
			return b
		}
	}
	panic(digits)
}

var delivered = barcode("00000004")

func TestIsBarcode(t *testing.T) {
	for _, s := range []string{"RC338848854TH", "ED852942182TH", "ET180232600TH", "EF023395845TH"} {
		if !IsBarcode(s) {
			t.Error(s)
		}
	}
	for _, s := range []string{"RC338848855TH", "RC383848854TH", "rc338848854th", "RC33884885TH", "", "RC338848854TH\n"} {
		if IsBarcode(s) {
			t.Errorf("%q", s)
		}
	}
}

func TestDates(t *testing.T) {
	for in, want := range map[string]string{
		"19/07/2562 18:12:26+07:00": "2019-07-19T11:12:26Z",
		"19/07/2019 18:12:26+07:00": "2019-07-19T11:12:26Z",
		"10/09/2562 10:17+07:00":    "2019-09-10T03:17:00Z",
		"29/02/2567 00:30:00+07:00": "2024-02-28T17:30:00Z",
		"10/09/2562 10:17":          "2019-09-10T03:17:00Z",
		"29/02/2566 10:00:00+07:00": "0001-01-01T00:00:00Z",
		"45/13/2562 10:00:00+07:00": "0001-01-01T00:00:00Z",
		"":                          "0001-01-01T00:00:00Z",
	} {
		if got := parseDate(in).UTC().Format(time.RFC3339); got != want {
			t.Errorf("%q: %s, want %s", in, got, want)
		}
	}
}

func TestTrack(t *testing.T) {
	c := mock(t)
	missing := barcode("00000000")
	items, quota, err := c.Track(ctx, Thai, strings.ToLower(delivered), missing, delivered)
	if err != nil {
		t.Fatal(err)
	}
	if e := items[delivered]; len(e) != 4 || e[0].Phase != Accepted || e[3].Phase != Delivered || e[3].Receiver == "" || e[3].At.IsZero() {
		t.Errorf("%+v", e)
	}
	if len(items[missing]) != 0 || quota != (Quota{2, 1500}) {
		t.Error(items[missing], quota)
	}
	receipts, _, err := c.TrackReceipts(ctx, Thai, "361101377131")
	if err != nil || len(receipts["361101377131"]["EB000000045TH"]) != 4 {
		t.Error(receipts, err)
	}
	if _, _, err := c.Track(ctx, Thai, "ส่งด่วน"); !errors.Is(err, ErrInvalidInput) {
		t.Error(err)
	}
}

func TestErrors(t *testing.T) {
	c := mock(t, "LIMIT=1")
	if _, _, err := at("bad-key", c.BaseURL).Track(ctx, Thai, delivered); !errors.Is(err, ErrUnauthorized) {
		t.Error(err)
	}
	if _, _, err := c.Track(ctx, Thai, delivered); err != nil {
		t.Error(err)
	}
	if _, _, err := c.Track(ctx, Thai, delivered); !errors.Is(err, ErrOverQuota) {
		t.Error(err)
	}
	if _, _, err := at("key", "http://127.0.0.1:1").Track(ctx, Thai, delivered); !errors.Is(err, ErrUnreachable) {
		t.Error(err)
	}
}

func TestLogin(t *testing.T) {
	var logins atomic.Int32
	var withdrawn atomic.Bool
	s := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasSuffix(r.URL.Path, "/authenticate/token") {
			fmt.Fprintf(w, `{"token":"t%d","expire":"2999-01-01 00:00:00+07:00"}`, logins.Add(1))
			return
		}
		if withdrawn.Load() && r.Header.Get("Authorization") == "Token t1" {
			w.WriteHeader(401)
			return
		}
		fmt.Fprint(w, `{"status":true,"response":{"items":[],"track_count":{}}}`)
	}))
	defer s.Close()
	c := at("key", s.URL)
	var wg sync.WaitGroup
	for i := 0; i < 3; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if _, _, err := c.Track(ctx, Thai, delivered); err != nil {
				t.Error(err)
			}
		}()
	}
	wg.Wait()
	if logins.Load() != 1 {
		t.Errorf("%d logins", logins.Load())
	}
	withdrawn.Store(true)
	if _, _, err := c.Track(ctx, Thai, delivered); err != nil || logins.Load() != 2 {
		t.Error(err, logins.Load())
	}
}

func TestStrangeAnswers(t *testing.T) {
	var answer atomic.Value
	hang := make(chan struct{})
	s := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") == "Token slow" {
			<-hang
		}
		if strings.HasSuffix(r.URL.Path, "/authenticate/token") {
			fmt.Fprint(w, `{"token":"t","expire":"2999-01-01 00:00:00+07:00"}`)
			return
		}
		fmt.Fprint(w, answer.Load())
	}))
	defer s.Close()
	defer close(hang)
	c := at("topsecret", s.URL)
	for body, want := range map[string]error{
		`{"status":true,"response":{}}`:                             ErrRejected,
		`{"status":true,"response":{"items":[1],"track_count":{}}}`: ErrRejected,
		`<html>maintenance`:                                         ErrUnreachable,
	} {
		answer.Store(body)
		if _, _, err := c.Track(ctx, Thai, delivered); !errors.Is(err, want) {
			t.Errorf("%s: %v", body, err)
		}
	}
	if s := fmt.Sprintf("%v %+v %#v", c, c, c); strings.Contains(s, "topsecret") {
		t.Error("the key is in the log:", s)
	}

	slow := at("slow", s.URL)
	go func() { _, _, _ = slow.Track(ctx, Thai, delivered) }()
	time.Sleep(50 * time.Millisecond)
	short, cancel := context.WithTimeout(ctx, 100*time.Millisecond)
	defer cancel()
	start := time.Now()
	if _, _, err := slow.Track(short, Thai, delivered); !errors.Is(err, context.DeadlineExceeded) || time.Since(start) > time.Second {
		t.Error("waited for someone else's login:", err, time.Since(start))
	}
}

func TestRateLimit(t *testing.T) {
	c := mock(t)
	var wg sync.WaitGroup
	for i := 0; i < 20; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if _, _, err := c.Track(ctx, Thai, delivered); err != nil {
				t.Error(err)
			}
		}()
	}
	wg.Wait()
}

func TestWebhook(t *testing.T) {
	type result struct {
		events []Event
		err    error
	}
	arrived := make(chan result, 1)
	s := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		e, err := ReadWebhook(r, "secret")
		arrived <- result{e, err}
	}))
	defer s.Close()
	ok, _, err := mock(t, "WEBHOOK="+s.URL).Subscribe(ctx, Thai, false, delivered)
	if err != nil || len(ok) != 1 {
		t.Fatal(ok, err)
	}
	select {
	case r := <-arrived:
		if r.err != nil || r.events[0].Phase != Delivered {
			t.Error(r)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("no webhook")
	}
	body, _ := json.Marshal(map[string]any{"items": []any{}})
	for key, want := range map[string]error{"other": ErrUnauthorized, "": ErrInvalidInput} { // a forgotten setting must not let everyone in
		r := httptest.NewRequest("POST", "/", strings.NewReader(string(body)))
		r.Header.Set("Authorization", "Bearer secret")
		if _, err := ReadWebhook(r, key); !errors.Is(err, want) {
			t.Error(key, err)
		}
	}
}
