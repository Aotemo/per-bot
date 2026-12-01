import { Client, Domain, EventDispatcher, WSClient } from "@larksuiteoapi/node-sdk";
import type { InboundCardAction, InboundEvent } from "../domain/inbound";
import type { FeishuCloudDoc, FeishuPort, GroupMember, InteractiveCard } from "../ports/feishu";

export type FeishuAdapterOptions = {
  appId: string;
  appSecret: string;
  domain: "feishu" | "lark";
};

export type FeishuAdapter = {
  port: FeishuPort;
  dispatcher: EventDispatcher;
  wsClient: WSClient;
};

/** Feishu client in long-connection mode: no public URL or webhook needed. */
export function createFeishuAdapter(options: FeishuAdapterOptions): FeishuAdapter {
  const client = new Client({
    appId: options.appId,
    appSecret: options.appSecret,
    domain: options.domain === "lark" ? Domain.Lark : Domain.Feishu,
  });

  return {
    port: {
      async replyInTopic(reply) {
        if (reply.format === "markdown") {
          const chunks = splitMarkdownForCards(reply.text);
          for (const chunk of chunks) {
            const result = await client.im.message.reply({
              path: { message_id: reply.topicId },
              data: {
                msg_type: "interactive",
                content: JSON.stringify(buildMarkdownReplyCard(chunk)),
                reply_in_thread: true,
              },
            });
            if (result.code !== 0) {
              throw new Error(`Feishu reply failed with ${result.code}: ${result.msg}`);
            }
          }
          return;
        }
        const result = await client.im.message.reply({
          path: { message_id: reply.topicId },
          data: {
            msg_type: "text",
            content: JSON.stringify({ text: reply.text }),
            reply_in_thread: true,
          },
        });
        if (result.code !== 0) {
          throw new Error(`Feishu reply failed with ${result.code}: ${result.msg}`);
        }
      },
      async sendMarkdownCardReply(reply) {
        const result = await client.im.message.reply({
          path: { message_id: reply.topicId },
          data: {
            msg_type: "interactive",
            content: JSON.stringify(buildMarkdownReplyCard(reply.text, { updatable: true })),
            reply_in_thread: true,
          },
        });
        if (result.code !== 0 || !result.data?.message_id) {
          throw new Error(`Feishu sendMarkdownCardReply failed with ${result.code}: ${result.msg}`);
        }
        return result.data.message_id;
      },
      async updateMarkdownCard(messageId, text) {
        const result = await client.im.message.patch({
          path: { message_id: messageId },
          data: {
            content: JSON.stringify(buildMarkdownReplyCard(text, { updatable: true })),
          },
        });
        if (result.code !== 0) {
          throw new Error(`Feishu updateMarkdownCard failed with ${result.code}: ${result.msg}`);
        }
      },
      async sendPrivateMessage(message) {
        const result = await client.im.message.create({
          params: { receive_id_type: "open_id" },
          data: {
            receive_id: message.openId,
            msg_type: "text",
            content: JSON.stringify({ text: message.text }),
          },
        });
        if (result.code !== 0) {
          throw new Error(`Feishu sendPrivateMessage failed with ${result.code}: ${result.msg}`);
        }
      },
      async sendCard(card) {
        const result = await client.im.message.create({
          params: { receive_id_type: "open_id" },
          data: {
            receive_id: card.openId,
            msg_type: "interactive",
            content: JSON.stringify(buildFeishuCardPayload(card)),
          },
        });
        if (result.code !== 0 || !result.data?.message_id) {
          throw new Error(`Feishu sendCard failed with ${result.code}: ${result.msg}`);
        }
        return result.data.message_id;
      },
      async updateCard(cardId, card) {
        const result = await client.im.message.patch({
          path: { message_id: cardId },
          data: {
            content: JSON.stringify(buildFeishuCardPayload(card)),
          },
        });
        if (result.code !== 0) {
          throw new Error(`Feishu updateCard failed with ${result.code}: ${result.msg}`);
        }
      },
      async listGroupMembers(chatId) {
        const members: GroupMember[] = [];
        let pageToken: string | undefined;
        do {
          const result = await client.im.chatMembers.get({
            path: { chat_id: chatId },
            params: {
              member_id_type: "open_id",
              ...(pageToken ? { page_token: pageToken } : {}),
            },
          });
          if (result.code !== 0) {
            throw new Error(`Feishu listGroupMembers failed with ${result.code}: ${result.msg}`);
          }
          for (const item of result.data?.items ?? []) {
            if (item.member_id) {
              members.push({ openId: item.member_id, name: item.name ?? null });
            }
          }
          pageToken = result.data?.has_more ? result.data.page_token : undefined;
        } while (pageToken);
        return members;
      },
      async listBotGroups() {
        const chatIds: string[] = [];
        let pageToken: string | undefined;
        do {
          const result = await client.im.chat.list({
            params: { page_size: 100, ...(pageToken ? { page_token: pageToken } : {}) },
          });
          if (result.code !== 0) {
            throw new Error(`Feishu listBotGroups failed with ${result.code}: ${result.msg}`);
          }
          for (const item of result.data?.items ?? []) {
            if (item.chat_id) {
              chatIds.push(item.chat_id);
            }
          }
          pageToken = result.data?.has_more ? result.data.page_token : undefined;
        } while (pageToken);
        return chatIds;
      },
      async downloadFile(messageId, fileKey) {
        const response = await client.im.messageResource.get({
          path: { message_id: messageId, file_key: fileKey },
          params: { type: "file" },
        });
        const stream = response.getReadableStream();
        const chunks: Buffer[] = [];
        for await (const chunk of stream) {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        }
        return Buffer.concat(chunks);
      },
      async readCloudDoc(rawUrl): Promise<FeishuCloudDoc> {
        const parsed = parseFeishuDocUrl(rawUrl);
        if (!parsed) {
          throw new Error(
            "Unsupported or invalid Feishu document URL. Only Feishu/Lark /docx/ and /wiki/ document links are supported.",
          );
        }

        let docToken = parsed.token;
        let title = "";

        if (parsed.kind === "wiki") {
          const nodeRes = await callFeishuApi(
            () => client.wiki.v2.space.getNode({ params: { token: parsed.token } }),
            "wiki.v2.space.getNode",
          );
          const node = nodeRes.data?.node;
          if (!node?.obj_token) {
            throw new Error(`Wiki node not found for token ${parsed.token}`);
          }
          if (node.obj_type !== "docx") {
            throw new Error(
              `Unsupported Feishu Wiki node type "${node.obj_type}". Currently only docx cloud documents are supported.`,
            );
          }
          docToken = node.obj_token;
          title = node.title?.trim() ?? "";
        }

        if (!title) {
          try {
            const metaRes = await client.docx.document.get({
              path: { document_id: docToken },
            });
            if (metaRes.code === 0) {
              title = metaRes.data?.document?.title?.trim() ?? "";
            }
          } catch {
            // Title lookup is best-effort; content fetch below is authoritative.
          }
        }

        let content = "";
        let markdownError: Error | null = null;
        try {
          const mdRes = await callFeishuApi(
            () =>
              client.docs.v1.content.get({
                params: {
                  doc_token: docToken,
                  doc_type: "docx",
                  content_type: "markdown",
                },
              }),
            "docs.v1.content.get",
          );
          content = mdRes.data?.content?.trim() ?? "";
        } catch (error) {
          markdownError = error instanceof Error ? error : new Error(String(error));
        }

        if (!content) {
          try {
            const rawRes = await callFeishuApi(
              () =>
                client.docx.document.rawContent({
                  path: { document_id: docToken },
                }),
              "docx.document.rawContent",
            );
            content = rawRes.data?.content?.trim() ?? "";
          } catch (rawError) {
            const fallbackErr = rawError instanceof Error ? rawError : new Error(String(rawError));
            throw markdownError ?? fallbackErr;
          }
        }

        return {
          title: title || docToken,
          docType: parsed.kind,
          token: docToken,
          url: parsed.normalizedUrl,
          content,
        };
      },
    },
    dispatcher: new EventDispatcher({}),
    wsClient: new WSClient({
      appId: options.appId,
      appSecret: options.appSecret,
      domain: options.domain === "lark" ? Domain.Lark : Domain.Feishu,
    }),
  };
}

export type ParsedFeishuDocUrl = {
  kind: "docx" | "wiki";
  token: string;
  normalizedUrl: string;
};

const ALLOWED_FEISHU_HOST_SUFFIXES = ["feishu.cn", "larksuite.com", "larkoffice.com"];
const PERMISSION_ERROR_CODES = new Set([131006, 1770032, 99991672, 99991668]);

function isAllowedFeishuHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return ALLOWED_FEISHU_HOST_SUFFIXES.some(
    (suffix) => lower === suffix || lower.endsWith(`.${suffix}`),
  );
}

/** Parses and validates a Feishu/Lark `/docx/` or `/wiki/` URL against an allowlist of Feishu domains. */
export function parseFeishuDocUrl(rawUrl: string): ParsedFeishuDocUrl | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return null;
  }
  if (!isAllowedFeishuHost(parsed.hostname)) {
    return null;
  }
  const match = /^\/(docx|wiki)\/([A-Za-z0-9_-]+)(?:\/|$)/.exec(parsed.pathname);
  if (!match?.[1] || !match[2]) {
    return null;
  }
  const kind = match[1] as "docx" | "wiki";
  const token = match[2];
  return {
    kind,
    token,
    normalizedUrl: `${parsed.origin}/${kind}/${token}`,
  };
}

function formatFeishuApiError(
  apiName: string,
  code: number | undefined,
  msg: string | undefined,
): Error {
  const detail = `${code ?? "unknown"}: ${msg ?? "unknown error"}`;
  const lowerMsg = (msg ?? "").toLowerCase();
  if (
    (code !== undefined && PERMISSION_ERROR_CODES.has(code)) ||
    lowerMsg.includes("permission") ||
    lowerMsg.includes("forbidden") ||
    lowerMsg.includes("no access")
  ) {
    return new Error(
      `No permission to read this Feishu document (${apiName} ${detail}). Please share the document/wiki with the bot or enable "Anyone in the organization with the link can view".`,
    );
  }
  return new Error(`Feishu ${apiName} failed (${detail})`);
}

async function callFeishuApi<T extends { code?: number | undefined; msg?: string | undefined }>(
  fn: () => Promise<T>,
  apiName: string,
): Promise<T> {
  let res: T;
  try {
    res = await fn();
  } catch (error) {
    // @larksuiteoapi/node-sdk may reject with an Axios-like error containing response.data.{code,msg}.
    const data =
      typeof error === "object" &&
      error !== null &&
      "response" in error &&
      typeof (error as { response?: { data?: unknown } }).response?.data === "object"
        ? ((error as { response?: { data?: { code?: number; msg?: string } } }).response?.data ??
          null)
        : null;
    if (data && (typeof data.code === "number" || typeof data.msg === "string")) {
      throw formatFeishuApiError(apiName, data.code, data.msg);
    }
    throw error instanceof Error ? error : new Error(String(error));
  }
  if (res.code !== 0) {
    throw formatFeishuApiError(apiName, res.code, res.msg);
  }
  return res;
}

type RawMessageEvent = {
  sender: {
    sender_type: string;
    sender_id?: { open_id?: string };
  };
  message: {
    message_id: string;
    chat_id: string;
    chat_type: string;
    message_type: string;
    root_id?: string;
    content: string;
    mentions?: Array<{ key: string; name: string; id: { open_id?: string } }>;
  };
};

/** Normalizes a Feishu `im.message.receive_v1` event; returns null for events to ignore. */
export function normalizeMessageEvent(
  event: RawMessageEvent,
  botOpenId?: string,
): InboundEvent | null {
  if (event.sender.sender_type !== "user") {
    return null;
  }

  const openId = event.sender.sender_id?.open_id;
  if (!openId) {
    return null;
  }

  const chatType = event.message.chat_type === "p2p" ? "private" : "group";

  if (event.message.message_type === "file") {
    let parsed: { file_key?: string; file_name?: string };
    try {
      parsed = JSON.parse(event.message.content) as {
        file_key?: string;
        file_name?: string;
      };
    } catch {
      return null;
    }
    if (!parsed.file_key || !parsed.file_name) {
      return null;
    }
    return {
      kind: "file",
      chatType,
      chatId: event.message.chat_id,
      topicId: event.message.root_id ?? null,
      messageId: event.message.message_id,
      sender: { openId, name: null },
      fileKey: parsed.file_key,
      fileName: parsed.file_name,
    };
  }

  if (event.message.message_type === "post") {
    const mentions = event.message.mentions ?? [];
    const post = extractPostText(event.message.content, mentions, botOpenId);
    if (!post) {
      return null;
    }
    const mentionsBot =
      post.mentionsBot ||
      (botOpenId ? mentions.some((m) => m.id.open_id === botOpenId) : mentions.length > 0);
    return {
      kind: "message",
      chatType,
      chatId: event.message.chat_id,
      topicId: event.message.root_id ?? null,
      messageId: event.message.message_id,
      sender: { openId, name: null },
      mentionsBot,
      text: post.text,
    };
  }

  if (event.message.message_type !== "text") {
    return null;
  }

  const mentions = event.message.mentions ?? [];
  const mentionsBot = botOpenId
    ? mentions.some((m) => m.id.open_id === botOpenId)
    : mentions.length > 0;

  const text = extractText(event.message.content, mentions, botOpenId);
  if (text === null) {
    return null;
  }

  return {
    kind: "message",
    chatType,
    chatId: event.message.chat_id,
    topicId: event.message.root_id ?? null,
    messageId: event.message.message_id,
    sender: { openId, name: null },
    mentionsBot,
    text,
  };
}

type FeishuMention = {
  key: string;
  name?: string;
  id?: { open_id?: string };
};

function replaceMentionKeys(
  rawText: string,
  mentions: FeishuMention[],
  botOpenId?: string,
): string {
  let text = rawText;
  for (let i = 0; i < mentions.length; i += 1) {
    const mention = mentions[i];
    if (!mention?.key) {
      continue;
    }
    const isBotMention = botOpenId
      ? mention.id?.open_id === botOpenId
      : mentions.length === 1 || i === 0;
    const replacement = isBotMention ? "" : mention.name ? `@${mention.name}` : "";
    // Feishu mention.key already includes leading "@" (e.g. "@_user_1"), but guard both forms.
    const keys = mention.key.startsWith("@") ? [mention.key] : [`@${mention.key}`, mention.key];
    for (const k of keys) {
      text = text.replaceAll(k, replacement);
    }
  }
  return text.replace(/[ \t]{2,}/g, " ").trim();
}

function extractText(
  content: string,
  mentions: FeishuMention[],
  botOpenId?: string,
): string | null {
  let parsed: { text?: string };
  try {
    parsed = JSON.parse(content) as { text?: string };
  } catch {
    return null;
  }
  return replaceMentionKeys(parsed.text ?? "", mentions, botOpenId);
}

type PostElement = {
  tag?: string;
  text?: string;
  href?: string;
  user_id?: string;
  user_name?: string;
};

type PostBody = {
  title?: string;
  content?: PostElement[][];
};

function extractPostText(
  content: string,
  mentions: FeishuMention[],
  botOpenId?: string,
): { text: string; mentionsBot: boolean } | null {
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(content) as Record<string, unknown>;
  } catch {
    return null;
  }

  let body: PostBody | null = null;
  if (Array.isArray(raw.content)) {
    body = raw as unknown as PostBody;
  } else {
    for (const candidate of Object.values(raw)) {
      if (
        typeof candidate === "object" &&
        candidate !== null &&
        Array.isArray((candidate as PostBody).content)
      ) {
        body = candidate as PostBody;
        break;
      }
    }
  }
  if (!body || !Array.isArray(body.content)) {
    return null;
  }

  let mentionsBot = false;
  const paragraphs: string[] = [];
  if (typeof body.title === "string" && body.title.trim()) {
    paragraphs.push(body.title.trim());
  }
  for (const row of body.content) {
    if (!Array.isArray(row)) continue;
    const parts: string[] = [];
    for (const el of row) {
      if (!el || typeof el !== "object") continue;
      if (el.tag === "text" && typeof el.text === "string") {
        parts.push(el.text);
      } else if (el.tag === "a") {
        const label = typeof el.text === "string" && el.text.trim() ? el.text.trim() : el.href;
        if (label) {
          parts.push(el.href && label !== el.href ? `${label} (${el.href})` : label);
        }
      } else if (el.tag === "at") {
        const isBot = botOpenId ? el.user_id === botOpenId : true;
        if (isBot) {
          mentionsBot = true;
        } else if (el.user_name) {
          parts.push(`@${el.user_name}`);
        }
      }
    }
    const line = parts.join("").trim();
    if (line) {
      paragraphs.push(line);
    }
  }

  const combined = replaceMentionKeys(paragraphs.join("\n"), mentions, botOpenId);
  if (!combined) {
    return null;
  }
  return { text: combined, mentionsBot };
}

/** Safe byte ceiling below Feishu's 30 KB interactive card payload limit. */
export const MAX_MARKDOWN_CARD_BYTES = 28_000;

/** Builds a Feishu Card JSON 2.0 payload that renders full Markdown cleanly without a header banner. */
export function buildMarkdownReplyCard(
  content: string,
  options: { updatable?: boolean } = {},
): Record<string, unknown> {
  return {
    schema: "2.0",
    config: options.updatable ? { width_mode: "fill", update_multi: true } : { width_mode: "fill" },
    body: {
      elements: [{ tag: "markdown", content }],
    },
  };
}

type FenceState = {
  header: string;
  markerChar: "`" | "~";
  markerLength: number;
};

function updateFenceState(current: FenceState | null, line: string): FenceState | null {
  const trimmed = line.trimStart();
  if (!current) {
    const openMatch = /^(`{3,}|~{3,})/.exec(trimmed);
    if (!openMatch?.[1]) {
      return null;
    }
    const marker = openMatch[1];
    const markerChar = marker[0] as "`" | "~";
    // Backtick info strings cannot contain backticks per CommonMark.
    if (markerChar === "`" && trimmed.slice(marker.length).includes("`")) {
      return null;
    }
    return { header: line, markerChar, markerLength: marker.length };
  }
  const closePattern = new RegExp(`^${current.markerChar}{${current.markerLength},}\\s*$`);
  return closePattern.test(trimmed) ? null : current;
}

function closingFenceFor(fence: FenceState): string {
  return fence.markerChar.repeat(fence.markerLength);
}

function cardByteLength(content: string): number {
  return Buffer.byteLength(JSON.stringify(buildMarkdownReplyCard(content)), "utf8");
}

function splitLongLine(
  line: string,
  maxCardBytes: number,
  prefix: string,
  suffix: string,
): string[] {
  const chars = Array.from(line);
  const parts: string[] = [];
  let start = 0;
  while (start < chars.length) {
    let low = 1;
    let high = chars.length - start;
    let best = 1;
    while (low <= high) {
      const mid = Math.floor((low + high) / 2);
      const candidate = `${prefix}${chars.slice(start, start + mid).join("")}${suffix}`;
      if (cardByteLength(candidate) <= maxCardBytes) {
        best = mid;
        low = mid + 1;
      } else {
        high = mid - 1;
      }
    }
    parts.push(`${prefix}${chars.slice(start, start + best).join("")}${suffix}`);
    start += best;
  }
  return parts;
}

/**
 * Splits a Markdown string into chunks whose Card JSON 2.0 payload stays within `maxCardBytes`.
 * Preserves fenced code blocks across chunk boundaries.
 */
export function splitMarkdownForCards(
  markdown: string,
  maxCardBytes = MAX_MARKDOWN_CARD_BYTES,
): string[] {
  if (cardByteLength(markdown) <= maxCardBytes) {
    return [markdown];
  }

  const lines = markdown.split("\n");
  const chunks: string[] = [];
  let currentLines: string[] = [];
  let openFence: FenceState | null = null;

  const flush = (fenceToClose: FenceState | null): void => {
    if (currentLines.length === 0) {
      return;
    }
    if (fenceToClose) {
      currentLines.push(closingFenceFor(fenceToClose));
    }
    chunks.push(currentLines.join("\n"));
    currentLines = [];
  };

  for (const line of lines) {
    const nextFence = updateFenceState(openFence, line);
    const closingSuffix = nextFence ? `\n${closingFenceFor(nextFence)}` : "";
    const candidateLines = [...currentLines, line];
    const candidate = `${candidateLines.join("\n")}${closingSuffix}`;

    if (cardByteLength(candidate) <= maxCardBytes) {
      currentLines.push(line);
      openFence = nextFence;
      continue;
    }

    if (currentLines.length > 0) {
      const carryFence = openFence;
      flush(carryFence);
      if (carryFence) {
        currentLines = [carryFence.header];
      }
      const retriedCandidate = `${[...currentLines, line].join("\n")}${closingSuffix}`;
      if (cardByteLength(retriedCandidate) <= maxCardBytes) {
        currentLines.push(line);
        openFence = nextFence;
        continue;
      }
      // Even a fresh chunk cannot hold this single line; clear reopened header and split the line directly.
      currentLines = [];
    }

    const prefix = openFence ? `${openFence.header}\n` : "";
    const suffix = openFence ? `\n${closingFenceFor(openFence)}` : "";
    const lineParts = splitLongLine(line, maxCardBytes, prefix, suffix);
    for (let i = 0; i < lineParts.length - 1; i++) {
      chunks.push(lineParts[i] ?? "");
    }
    const lastPart = lineParts.at(-1);
    if (lastPart !== undefined) {
      // If we were inside an open fence, strip the temporary closing fence so subsequent lines stay inside it.
      if (openFence && suffix && lastPart.endsWith(suffix)) {
        currentLines = [lastPart.slice(0, -suffix.length)];
      } else {
        currentLines = [lastPart];
      }
    }
    openFence = nextFence;
  }

  flush(openFence);
  return chunks.length > 0 ? chunks : [""];
}

function buildFeishuCardPayload(card: InteractiveCard): Record<string, unknown> {
  const elements: Array<Record<string, unknown>> = [
    {
      tag: "div",
      text: { tag: "lark_md", content: card.body },
    },
  ];
  for (const item of card.items) {
    elements.push({
      tag: "div",
      text: { tag: "lark_md", content: item.text },
    });
    const editAction = item.actions.find((btn) => btn.action === "edit_memory");
    const nonEditActions = item.actions.filter((btn) => btn.action !== "edit_memory");
    if (nonEditActions.length > 0) {
      elements.push({
        tag: "action",
        actions: nonEditActions.map((btn) => ({
          tag: "button",
          text: { tag: "plain_text", content: btn.label },
          type: "default",
          value: { action: btn.action, ...btn.payload },
        })),
      });
    }
    if (editAction) {
      elements.push({
        tag: "form",
        name: `edit_form_${item.id}`,
        elements: [
          {
            tag: "input",
            name: "text",
            placeholder: { tag: "plain_text", content: "Edit memory text..." },
          },
          {
            tag: "button",
            name: `submit_${item.id}`,
            text: { tag: "plain_text", content: editAction.label },
            type: "default",
            action_type: "form_submit",
            value: { action: editAction.action, ...editAction.payload },
          },
        ],
      });
    }
  }
  return {
    // update_multi is required for im.message.patch to update a sent card.
    config: { wide_screen_mode: true, update_multi: true },
    header: {
      title: { tag: "plain_text", content: card.title },
    },
    elements,
  };
}

export type RawCardActionEvent = {
  operator?: { open_id?: string };
  context?: { open_message_id?: string };
  action?: {
    value?: Record<string, unknown>;
    form_value?: Record<string, unknown>;
  };
};

export function normalizeCardActionEvent(event: RawCardActionEvent): InboundCardAction | null {
  const actorOpenId = event.operator?.open_id;
  const cardId = event.context?.open_message_id;
  const value = event.action?.value;
  const action = typeof value?.action === "string" ? value.action : null;
  if (!actorOpenId || !cardId || !action || !value) {
    return null;
  }
  return {
    kind: "card_action",
    cardId,
    action,
    payload: { ...value, ...(event.action?.form_value ?? {}) },
    actorOpenId,
  };
}
