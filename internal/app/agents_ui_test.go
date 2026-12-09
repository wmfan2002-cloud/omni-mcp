package app_test

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/cookiejar"
	"net/url"
	"strings"
	"testing"
	"time"

	"omni-mcp/internal/agent"
	"omni-mcp/internal/config"
)

func TestAgentsPortalLoginApproveAndRevoke(t *testing.T) {
	h := newHarness(t)
	jar, err := cookiejar.New(nil)
	if err != nil {
		t.Fatal(err)
	}
	client := &http.Client{
		Jar: jar,
		CheckRedirect: func(req *http.Request, via []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}

	// 1. Agent starts pairing without needing VPS SSH
	startBody := []byte(`{"name":"office-pc","os":"windows"}`)
	resp, err := http.Post(h.base+"/agent/pair/start", "application/json", bytes.NewReader(startBody))
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("pair/start status=%d", resp.StatusCode)
	}
	var startRes struct {
		Code       string `json:"code"`
		PollToken  string `json:"poll_token"`
		ApproveURL string `json:"approve_url"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&startRes); err != nil {
		t.Fatal(err)
	}

	// 2. Unauthenticated GET /agents?code=... renders login page showing verification code
	pageResp, err := client.Get(h.base + "/agents?code=" + startRes.Code)
	if err != nil {
		t.Fatal(err)
	}
	loginHTML, _ := io.ReadAll(pageResp.Body)
	_ = pageResp.Body.Close()
	if pageResp.StatusCode != http.StatusOK || !strings.Contains(string(loginHTML), startRes.Code) {
		t.Fatalf("expected login page with code %s, got status=%d", startRes.Code, pageResp.StatusCode)
	}

	// 3. Login with Hub admin credentials
	form := url.Values{
		"username": {"tester"},
		"password": {testPassword},
		"next":     {"/agents?code=" + startRes.Code},
		"code":     {startRes.Code},
	}
	loginResp, err := client.PostForm(h.base+"/agents/login", form)
	if err != nil {
		t.Fatal(err)
	}
	_ = loginResp.Body.Close()
	if loginResp.StatusCode != http.StatusSeeOther {
		t.Fatalf("expected 303 after login, got %d", loginResp.StatusCode)
	}

	// 4. Authenticated GET /agents sets CSRF cookie and renders management portal
	authedResp, err := client.Get(h.base + "/agents?code=" + startRes.Code)
	if err != nil {
		t.Fatal(err)
	}
	portalBody, _ := io.ReadAll(authedResp.Body)
	_ = authedResp.Body.Close()
	if authedResp.StatusCode != http.StatusOK || !strings.Contains(string(portalBody), "设备管理中心") {
		t.Fatalf("expected authenticated portal page, got status=%d", authedResp.StatusCode)
	}
	u, _ := url.Parse(h.base + "/agents")
	csrf := ""
	for _, c := range jar.Cookies(u) {
		if c.Name == "omni_portal_csrf" {
			csrf = c.Value
		}
	}
	if csrf == "" {
		t.Fatal("expected omni_portal_csrf cookie")
	}

	// 5. Approve without CSRF must be rejected
	badReq, _ := http.NewRequest(http.MethodPost, h.base+"/agents/api/approve", strings.NewReader(`{"code":"`+startRes.Code+`"}`))
	badReq.Header.Set("Content-Type", "application/json")
	badResp, err := client.Do(badReq)
	if err != nil {
		t.Fatal(err)
	}
	_ = badResp.Body.Close()
	if badResp.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 without CSRF, got %d", badResp.StatusCode)
	}

	// 6. Approve with CSRF succeeds
	okReq, _ := http.NewRequest(http.MethodPost, h.base+"/agents/api/approve", strings.NewReader(`{"code":"`+startRes.Code+`"}`))
	okReq.Header.Set("Content-Type", "application/json")
	okReq.Header.Set("X-Omni-CSRF", csrf)
	okResp, err := client.Do(okReq)
	if err != nil {
		t.Fatal(err)
	}
	_ = okResp.Body.Close()
	if okResp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 on approve, got %d", okResp.StatusCode)
	}

	// 7. Agent polls and receives its issued per-device token
	pollBody, _ := json.Marshal(map[string]string{"code": startRes.Code, "poll_token": startRes.PollToken})
	pollResp, err := http.Post(h.base+"/agent/pair/poll", "application/json", bytes.NewReader(pollBody))
	if err != nil {
		t.Fatal(err)
	}
	var pollRes struct {
		Status string `json:"status"`
		Name   string `json:"name"`
		Token  string `json:"token"`
	}
	_ = json.NewDecoder(pollResp.Body).Decode(&pollRes)
	_ = pollResp.Body.Close()
	if pollRes.Status != "approved" || pollRes.Name != "office-pc" || pollRes.Token == "" {
		t.Fatalf("unexpected poll result: %+v", pollRes)
	}

	// 8. Revoke device from portal
	revReq, _ := http.NewRequest(http.MethodPost, h.base+"/agents/api/revoke", strings.NewReader(`{"name":"office-pc"}`))
	revReq.Header.Set("Content-Type", "application/json")
	revReq.Header.Set("X-Omni-CSRF", csrf)
	revResp, err := client.Do(revReq)
	if err != nil {
		t.Fatal(err)
	}
	_ = revResp.Body.Close()
	if revResp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 on revoke, got %d", revResp.StatusCode)
	}
}

func TestAgentsPortalMultiAllowDirsAndStaticTokensReveal(t *testing.T) {
	const staticSecret = "omni_static_test_secret_987654"
	h := newHarnessWith(t, func(cfg *config.Config) {
		cfg.Auth.StaticTokens = []config.StaticToken{{
			Name:           "cli-agents",
			Token:          staticSecret,
			AllowedTargets: []string{"office-pc"},
		}}
	})

	jar, err := cookiejar.New(nil)
	if err != nil {
		t.Fatal(err)
	}
	client := &http.Client{
		Jar: jar,
		CheckRedirect: func(req *http.Request, via []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}

	// 1. Pair and connect an Agent configured with TWO allowed directories
	startResp, err := http.Post(h.base+"/agent/pair/start", "application/json", strings.NewReader(`{"name":"office-pc","os":"linux"}`))
	if err != nil {
		t.Fatal(err)
	}
	var startRes struct {
		Code      string `json:"code"`
		PollToken string `json:"poll_token"`
	}
	_ = json.NewDecoder(startResp.Body).Decode(&startRes)
	_ = startResp.Body.Close()

	loginResp, err := client.PostForm(h.base+"/agents/login", url.Values{
		"username": {"tester"},
		"password": {testPassword},
		"next":     {"/agents"},
	})
	if err != nil {
		t.Fatal(err)
	}
	_ = loginResp.Body.Close()

	pageResp, err := client.Get(h.base + "/agents")
	if err != nil {
		t.Fatal(err)
	}
	pageBytes, _ := io.ReadAll(pageResp.Body)
	_ = pageResp.Body.Close()
	if strings.Contains(string(pageBytes), staticSecret) {
		t.Fatal("GET /agents HTML must NEVER embed plaintext static token")
	}

	u, _ := url.Parse(h.base + "/agents")
	csrf := ""
	for _, c := range jar.Cookies(u) {
		if c.Name == "omni_portal_csrf" {
			csrf = c.Value
		}
	}
	if csrf == "" {
		t.Fatal("missing omni_portal_csrf cookie")
	}

	appReq, _ := http.NewRequest(http.MethodPost, h.base+"/agents/api/approve", strings.NewReader(`{"code":"`+startRes.Code+`"}`))
	appReq.Header.Set("Content-Type", "application/json")
	appReq.Header.Set("X-Omni-CSRF", csrf)
	appResp, err := client.Do(appReq)
	if err != nil {
		t.Fatal(err)
	}
	_ = appResp.Body.Close()

	pollBody, _ := json.Marshal(map[string]string{"code": startRes.Code, "poll_token": startRes.PollToken})
	pollResp, err := http.Post(h.base+"/agent/pair/poll", "application/json", bytes.NewReader(pollBody))
	if err != nil {
		t.Fatal(err)
	}
	var pollRes struct {
		Token string `json:"token"`
	}
	_ = json.NewDecoder(pollResp.Body).Decode(&pollRes)
	_ = pollResp.Body.Close()

	dirA := t.TempDir()
	dirB := t.TempDir()
	agClient, err := agent.NewClient(agent.ClientOptions{
		Hub:       h.base,
		Token:     pollRes.Token,
		Name:      "office-pc",
		AllowDirs: []string{dirA, dirB},
		ReadOnly:  true,
		NoPrompt:  true,
		Log:       slog.New(slog.DiscardHandler),
	})
	if err != nil {
		t.Fatal(err)
	}
	defer agClient.Close()

	agCtx, agCancel := context.WithCancel(context.Background())
	defer agCancel()
	go func() { _ = agClient.Run(agCtx) }()

	// 2. Poll GET /agents/api/state: must show BOTH allow_dirs and static_tokens metadata WITHOUT plaintext secret
	var stateBody []byte
	var parsedState struct {
		StaticTokens []struct {
			Name           string   `json:"name"`
			Token          string   `json:"token"`
			AllowedTargets []string `json:"allowed_targets"`
		} `json:"static_tokens"`
		Devices []struct {
			Name      string   `json:"name"`
			Online    bool     `json:"online"`
			ReadOnly  bool     `json:"read_only"`
			Workdir   string   `json:"workdir"`
			AllowDirs []string `json:"allow_dirs"`
		} `json:"devices"`
	}
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		stResp, serr := client.Get(h.base + "/agents/api/state")
		if serr == nil {
			stateBody, _ = io.ReadAll(stResp.Body)
			_ = stResp.Body.Close()
			_ = json.Unmarshal(stateBody, &parsedState)
			if len(parsedState.Devices) == 1 && parsedState.Devices[0].Online {
				break
			}
		}
		time.Sleep(25 * time.Millisecond)
	}
	if strings.Contains(string(stateBody), staticSecret) {
		t.Fatal("GET /agents/api/state must NEVER leak plaintext static token")
	}
	if len(parsedState.StaticTokens) != 1 || parsedState.StaticTokens[0].Name != "cli-agents" {
		t.Fatalf("expected static_tokens metadata in /agents/api/state, got %+v", parsedState.StaticTokens)
	}
	if len(parsedState.Devices) != 1 || !parsedState.Devices[0].Online || !parsedState.Devices[0].ReadOnly {
		t.Fatalf("expected online read-only device in /agents/api/state, got %+v", parsedState.Devices)
	}
	if gotDirs := parsedState.Devices[0].AllowDirs; len(gotDirs) != 2 || gotDirs[0] != dirA || gotDirs[1] != dirB {
		t.Fatalf("expected both authorized folders [%s, %s] in AllowDirs, got %+v", dirA, dirB, gotDirs)
	}

	// 3. POST /agents/api/tokens without CSRF must return 403; with CSRF must return the token
	noCSRFReq, _ := http.NewRequest(http.MethodPost, h.base+"/agents/api/tokens", strings.NewReader(`{}`))
	noCSRFResp, err := client.Do(noCSRFReq)
	if err != nil {
		t.Fatal(err)
	}
	_ = noCSRFResp.Body.Close()
	if noCSRFResp.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 on /agents/api/tokens without CSRF, got %d", noCSRFResp.StatusCode)
	}

	tokReq, _ := http.NewRequest(http.MethodPost, h.base+"/agents/api/tokens", strings.NewReader(`{}`))
	tokReq.Header.Set("Content-Type", "application/json")
	tokReq.Header.Set("X-Omni-CSRF", csrf)
	tokResp, err := client.Do(tokReq)
	if err != nil {
		t.Fatal(err)
	}
	var tokRes struct {
		Tokens []struct {
			Name  string `json:"name"`
			Token string `json:"token"`
		} `json:"tokens"`
	}
	_ = json.NewDecoder(tokResp.Body).Decode(&tokRes)
	_ = tokResp.Body.Close()
	if tokResp.StatusCode != http.StatusOK || len(tokRes.Tokens) != 1 || tokRes.Tokens[0].Token != staticSecret {
		t.Fatalf("expected CSRF-protected /agents/api/tokens to return static token, got status=%d res=%+v", tokResp.StatusCode, tokRes)
	}
}
