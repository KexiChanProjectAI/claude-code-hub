import { describe, expect, test } from "vitest";
import { resolveBufferedPrefixCompletedAtMs } from "@/app/v1/_lib/proxy/forwarder";

const encode = (text: string) => new TextEncoder().encode(text);
const content =
  'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"x"}}\n\n';
const usage =
  'event: message_delta\ndata: {"type":"message_delta","usage":{"input_tokens":7,"output_tokens":2}}\n\n';
const stop = 'event: message_stop\ndata: {"type":"message_stop"}\n\n';

describe("resolveBufferedPrefixCompletedAtMs", () => {
  test("a prefix holding the terminal event completed when its last chunk arrived", () => {
    expect(
      resolveBufferedPrefixCompletedAtMs({
        chunks: [encode(content), encode(usage + stop)],
        providerType: "claude",
        bufferedChunkReceivedAtMs: 1_000,
        upstreamEndedAtMs: null,
      })
    ).toBe(1_000);
  });

  test("an incomplete prefix records nothing", () => {
    expect(
      resolveBufferedPrefixCompletedAtMs({
        chunks: [encode(content + usage)],
        providerType: "claude",
        bufferedChunkReceivedAtMs: 1_000,
        upstreamEndedAtMs: null,
      })
    ).toBeNull();
  });

  test("upstream EOF while buffered wins over chunk arrival", () => {
    expect(
      resolveBufferedPrefixCompletedAtMs({
        chunks: [encode(content)],
        providerType: "claude",
        bufferedChunkReceivedAtMs: 1_000,
        upstreamEndedAtMs: 1_200,
      })
    ).toBe(1_200);
  });

  test("an error frame in the prefix records nothing", () => {
    expect(
      resolveBufferedPrefixCompletedAtMs({
        chunks: [
          encode('event: error\ndata: {"type":"error","error":{"type":"overloaded_error"}}\n\n'),
        ],
        providerType: "claude",
        bufferedChunkReceivedAtMs: 1_000,
        upstreamEndedAtMs: null,
      })
    ).toBeNull();
  });

  test("without a recorded arrival time nothing is recorded", () => {
    expect(
      resolveBufferedPrefixCompletedAtMs({
        chunks: [encode(content + usage + stop)],
        providerType: "claude",
        bufferedChunkReceivedAtMs: null,
        upstreamEndedAtMs: null,
      })
    ).toBeNull();
  });
});
