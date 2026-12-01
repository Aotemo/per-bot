import { beforeEach, describe, expect, it, vi } from "vitest";

const replyMock = vi.fn();
const patchMock = vi.fn();
const docsContentGetMock = vi.fn();
const docxGetMock = vi.fn();
const docxRawContentMock = vi.fn();
const wikiGetNodeMock = vi.fn();

vi.mock("@larksuiteoapi/node-sdk", () => {
  class Client {
    im = {
      message: {
        reply: replyMock,
        create: vi.fn(),
        patch: patchMock,
      },
      chatMembers: { get: vi.fn() },
      chat: { list: vi.fn() },
      messageResource: { get: vi.fn() },
    };
    docs = {
      v1: {
        content: {
          get: docsContentGetMock,
        },
      },
    };
    docx = {
      document: {
        get: docxGetMock,
        rawContent: docxRawContentMock,
      },
    };
    wiki = {
      v2: {
        space: {
          getNode: wikiGetNodeMock,
        },
      },
    };
  }
  class EventDispatcher {}
  class WSClient {}
  return {
    Client,
    Domain: { Feishu: "feishu", Lark: "lark" },
    EventDispatcher,
    WSClient,
  };
});

import {
  buildMarkdownReplyCard,
  createFeishuAdapter,
  normalizeMessageEvent,
  parseFeishuDocUrl,
  splitMarkdownForCards,
} from "../src/adapters/feishu";

describe("Feishu Markdown Card 2.0 replies", () => {
  beforeEach(() => {
    replyMock.mockReset();
    patchMock.mockReset();
    docsContentGetMock.mockReset();
    docxGetMock.mockReset();
    docxRawContentMock.mockReset();
    wikiGetNodeMock.mockReset();
    replyMock.mockResolvedValue({ code: 0, msg: "ok", data: { message_id: "om_card_1" } });
    patchMock.mockResolvedValue({ code: 0, msg: "ok" });
  });

  it("builds a Card JSON 2.0 payload with a full-width markdown element and no header", () => {
    const card = buildMarkdownReplyCard("## 标题\n\n- `code`\n- **bold**");
    expect(card).toEqual({
      schema: "2.0",
      config: { width_mode: "fill" },
      body: {
        elements: [
          {
            tag: "markdown",
            content: "## 标题\n\n- `code`\n- **bold**",
          },
        ],
      },
    });
  });

  it("sends interactive Card 2.0 when replyInTopic format is markdown, and plain text otherwise", async () => {
    const adapter = createFeishuAdapter({
      appId: "cli_test",
      appSecret: "secret",
      domain: "feishu",
    });

    await adapter.port.replyInTopic({
      chatId: "oc_1",
      topicId: "om_root",
      text: "## 总结\n\n使用 **Card 2.0** 渲染。",
      format: "markdown",
    });

    expect(replyMock).toHaveBeenCalledTimes(1);
    expect(replyMock).toHaveBeenCalledWith({
      path: { message_id: "om_root" },
      data: {
        msg_type: "interactive",
        content: JSON.stringify(buildMarkdownReplyCard("## 总结\n\n使用 **Card 2.0** 渲染。")),
        reply_in_thread: true,
      },
    });

    replyMock.mockClear();
    await adapter.port.replyInTopic({
      chatId: "oc_1",
      topicId: "om_root",
      text: "Thinking...",
    });

    expect(replyMock).toHaveBeenCalledTimes(1);
    expect(replyMock).toHaveBeenCalledWith({
      path: { message_id: "om_root" },
      data: {
        msg_type: "text",
        content: JSON.stringify({ text: "Thinking..." }),
        reply_in_thread: true,
      },
    });
  });

  it("splits long markdown replies into multiple cards within the byte ceiling and preserves code fences", () => {
    const codeLines = Array.from(
      { length: 12 },
      (_, i) => `const line${i} = "这是一段示例中文代码内容_${i}";`,
    );
    const markdown = ["## 说明", "", "```ts", ...codeLines, "```", "", "结束段落。"].join("\n");
    const maxBytes = 360;

    const chunks = splitMarkdownForCards(markdown, maxBytes);
    expect(chunks.length).toBeGreaterThan(1);

    for (const chunk of chunks) {
      const byteSize = Buffer.byteLength(JSON.stringify(buildMarkdownReplyCard(chunk)), "utf8");
      expect(byteSize).toBeLessThanOrEqual(maxBytes);
    }

    // Every chunk that opens a ```ts fence must also close it cleanly.
    for (const chunk of chunks) {
      const fenceLines = chunk.split("\n").filter((l) => l.trim().startsWith("```"));
      expect(fenceLines.length % 2).toBe(0);
    }
    expect(chunks.some((c) => c.includes("```ts"))).toBe(true);
    expect(chunks.at(-1)).toContain("结束段落。");
  });

  it("splits an oversized single line without breaking multi-byte Unicode characters", () => {
    const longLine = "🚀中文".repeat(60);
    const maxBytes = 260;

    const chunks = splitMarkdownForCards(longLine, maxBytes);
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.join("")).toBe(longLine);
    for (const chunk of chunks) {
      const byteSize = Buffer.byteLength(JSON.stringify(buildMarkdownReplyCard(chunk)), "utf8");
      expect(byteSize).toBeLessThanOrEqual(maxBytes);
    }
  });

  it("supports in-place updatable markdown cards via sendMarkdownCardReply and updateMarkdownCard", async () => {
    const adapter = createFeishuAdapter({
      appId: "cli_test",
      appSecret: "secret",
      domain: "feishu",
    });

    const msgId = await adapter.port.sendMarkdownCardReply?.({
      chatId: "oc_1",
      topicId: "om_root",
      text: "⏳ 正在思考...",
    });
    expect(msgId).toBe("om_card_1");
    expect(replyMock).toHaveBeenCalledTimes(1);

    await adapter.port.updateMarkdownCard?.("om_card_1", "**最终回答**");
    expect(patchMock).toHaveBeenCalledWith({
      path: { message_id: "om_card_1" },
      data: {
        content: JSON.stringify(buildMarkdownReplyCard("**最终回答**", { updatable: true })),
      },
    });
  });
});

describe("Feishu message normalization", () => {
  it("strips @_user_1 bot mention while preserving other mentioned users by name", () => {
    const event = normalizeMessageEvent(
      {
        sender: { sender_type: "user", sender_id: { open_id: "ou_u1" } },
        message: {
          message_id: "m1",
          chat_id: "oc_g1",
          chat_type: "group",
          message_type: "text",
          content: JSON.stringify({ text: "@_user_1 请问 @_user_2 明天开会吗？" }),
          mentions: [
            { key: "@_user_1", name: "PerBot", id: { open_id: "ou_bot" } },
            { key: "@_user_2", name: "张三", id: { open_id: "ou_zhang" } },
          ],
        },
      },
      "ou_bot",
    );
    expect(event).toMatchObject({
      kind: "message",
      mentionsBot: true,
      text: "请问 @张三 明天开会吗？",
    });
  });

  it("parses Feishu rich-text post messages and ignores malformed JSON safely", () => {
    const postEvent = normalizeMessageEvent(
      {
        sender: { sender_type: "user", sender_id: { open_id: "ou_u1" } },
        message: {
          message_id: "m2",
          chat_id: "oc_g1",
          chat_type: "group",
          message_type: "post",
          content: JSON.stringify({
            zh_cn: {
              title: "周报问题",
              content: [
                [
                  { tag: "at", user_id: "ou_bot", user_name: "PerBot" },
                  { tag: "text", text: " 帮我看下 " },
                  { tag: "a", text: "设计文档", href: "https://example.com/doc" },
                ],
              ],
            },
          }),
        },
      },
      "ou_bot",
    );
    expect(postEvent).toMatchObject({
      kind: "message",
      mentionsBot: true,
      text: "周报问题\n帮我看下 设计文档 (https://example.com/doc)",
    });

    const malformed = normalizeMessageEvent(
      {
        sender: { sender_type: "user", sender_id: { open_id: "ou_u1" } },
        message: {
          message_id: "m3",
          chat_id: "oc_dm",
          chat_type: "p2p",
          message_type: "text",
          content: "{broken json",
        },
      },
      "ou_bot",
    );
    expect(malformed).toBeNull();
  });
});

describe("Feishu cloud document reader", () => {
  beforeEach(() => {
    docsContentGetMock.mockReset();
    docxGetMock.mockReset();
    docxRawContentMock.mockReset();
    wikiGetNodeMock.mockReset();
  });

  it("parses valid Feishu/Lark /docx/ and /wiki/ URLs and rejects non-Feishu or unsupported paths", () => {
    expect(
      parseFeishuDocUrl("https://myteam.feishu.cn/docx/AbCd1234_xyz?from=from_copylink#h1"),
    ).toEqual({
      kind: "docx",
      token: "AbCd1234_xyz",
      normalizedUrl: "https://myteam.feishu.cn/docx/AbCd1234_xyz",
    });
    expect(parseFeishuDocUrl("https://acme.larksuite.com/wiki/Wk9988")).toEqual({
      kind: "wiki",
      token: "Wk9988",
      normalizedUrl: "https://acme.larksuite.com/wiki/Wk9988",
    });
    expect(parseFeishuDocUrl("https://evil.example.com/docx/AbCd1234")).toBeNull();
    expect(parseFeishuDocUrl("https://myteam.feishu.cn/sheets/Sh123")).toBeNull();
  });

  it("reads a /docx/ URL as Markdown via docs.v1.content.get and fetches title via docx.document.get", async () => {
    docxGetMock.mockResolvedValue({ code: 0, data: { document: { title: "架构设计" } } });
    docsContentGetMock.mockResolvedValue({
      code: 0,
      data: { content: "# 架构设计\n\n## 目标\n\n高可用部署。" },
    });

    const adapter = createFeishuAdapter({
      appId: "cli_test",
      appSecret: "secret",
      domain: "feishu",
    });
    const doc = await adapter.port.readCloudDoc?.("https://demo.feishu.cn/docx/DocTok123?foo=bar");
    expect(doc).toEqual({
      title: "架构设计",
      docType: "docx",
      token: "DocTok123",
      url: "https://demo.feishu.cn/docx/DocTok123",
      content: "# 架构设计\n\n## 目标\n\n高可用部署。",
    });
  });

  it("resolves /wiki/ nodes to docx and falls back to rawContent when markdown endpoint fails", async () => {
    wikiGetNodeMock.mockResolvedValue({
      code: 0,
      data: { node: { obj_token: "RealDoc99", obj_type: "docx", title: "团队规范" } },
    });
    docsContentGetMock.mockResolvedValue({ code: 99991400, msg: "unsupported" });
    docxRawContentMock.mockResolvedValue({ code: 0, data: { content: "纯文本规范内容" } });

    const adapter = createFeishuAdapter({
      appId: "cli_test",
      appSecret: "secret",
      domain: "feishu",
    });
    const doc = await adapter.port.readCloudDoc?.("https://demo.feishu.cn/wiki/WikiTok1");
    expect(doc).toEqual({
      title: "团队规范",
      docType: "wiki",
      token: "RealDoc99",
      url: "https://demo.feishu.cn/wiki/WikiTok1",
      content: "纯文本规范内容",
    });
  });

  it("returns a helpful permission hint when Feishu rejects document access", async () => {
    docxGetMock.mockResolvedValue({ code: 1770032, msg: "forbiden" });
    docsContentGetMock.mockResolvedValue({ code: 1770032, msg: "forbiden" });
    docxRawContentMock.mockResolvedValue({ code: 1770032, msg: "forbiden" });

    const adapter = createFeishuAdapter({
      appId: "cli_test",
      appSecret: "secret",
      domain: "feishu",
    });
    await expect(
      adapter.port.readCloudDoc?.("https://demo.feishu.cn/docx/PrivateDoc"),
    ).rejects.toThrow(/No permission to read this Feishu document/);
  });
});
