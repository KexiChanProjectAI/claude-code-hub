package capture

import (
	"strings"
	"testing"
)

// cacheTokensDetails 用于按模态扣除缓存 token，紧凑化后必须保留（与 TS 端一致）。
func TestMeteringObserverKeepsGeminiCacheTokensDetails(t *testing.T) {
	observer := NewMeteringObserver("gemini", 0)
	frame := `data: {"candidates":[{"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":200,` +
		`"cachedContentTokenCount":100,"candidatesTokenCount":3,` +
		`"promptTokensDetails":[{"modality":"TEXT","tokenCount":100},{"modality":"IMAGE","tokenCount":100}],` +
		`"cacheTokensDetails":[{"modality":"IMAGE","tokenCount":100},{"ignored":"x"}]}}` + "\n\n"
	observer.Observe([]byte(frame))
	result := observer.Finish()

	if !strings.Contains(result.Text, `"cacheTokensDetails":[{"modality":"IMAGE","tokenCount":100}`) {
		t.Fatalf("cacheTokensDetails not retained: %s", result.Text)
	}
	if strings.Contains(result.Text, "ignored") {
		t.Fatalf("unexpected field retained: %s", result.Text)
	}
}

// Retained frames are emitted in wire order: replacing a slot's value must not leave the
// newer frame ahead of an older one, or Gemini's last-cumulative-usage rule bills too little.
func TestMeteringObserverEmitsEvidenceInWireOrder(t *testing.T) {
	observer := NewMeteringObserver("gemini", 0)
	frames := []string{
		`data: {"usageMetadata":{"promptTokenCount":10}}` + "\n\n",
		`data: {"model":"gemini-2.5-pro","responseId":"resp-1","usageMetadata":{"promptTokenCount":10,"candidatesTokenCount":20}}` + "\n\n",
		`data: {"candidates":[{"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":10,"candidatesTokenCount":100}}` + "\n\n",
	}
	for _, frame := range frames {
		observer.Observe([]byte(frame))
	}
	text := observer.Finish().Text
	at20 := strings.Index(text, `"candidatesTokenCount":20`)
	at100 := strings.Index(text, `"candidatesTokenCount":100`)
	if at20 < 0 || at100 < 0 {
		t.Fatalf("expected both usage frames retained: %s", text)
	}
	if at20 > at100 {
		t.Fatalf("older frame emitted after the newer one: %s", text)
	}
}
