/** An outbound Feishu action: a reply inside a topic (plain text by default, or rendered Markdown card). */
export type ReplyInTopic = {
  chatId: string;
  topicId: string;
  text: string;
  format?: "text" | "markdown";
};

export type PrivateMessage = {
  openId: string;
  text: string;
};

export type CardActionButton = {
  label: string;
  action: string;
  payload: Record<string, unknown>;
};

export type CardItem = {
  id: string;
  text: string;
  actions: CardActionButton[];
};

export type InteractiveCard = {
  openId: string;
  title: string;
  body: string;
  items: CardItem[];
};

export type GroupMember = {
  openId: string;
  name: string | null;
};

export type FeishuCloudDoc = {
  title: string;
  docType: "docx" | "wiki";
  token: string;
  url: string;
  content: string;
};

export type FeishuPort = {
  replyInTopic(reply: ReplyInTopic): Promise<void>;
  /** Optional: sends an updatable Markdown Card 2.0 reply and returns its message_id. */
  sendMarkdownCardReply?(reply: { chatId: string; topicId: string; text: string }): Promise<string>;
  /** Optional: updates an existing Markdown Card 2.0 message in-place. */
  updateMarkdownCard?(messageId: string, text: string): Promise<void>;
  sendPrivateMessage(message: PrivateMessage): Promise<void>;
  sendCard(card: InteractiveCard): Promise<string>;
  updateCard(cardId: string, card: InteractiveCard): Promise<void>;
  listGroupMembers(chatId: string): Promise<GroupMember[]>;
  /** Chat ids of every group the bot has been added to. */
  listBotGroups(): Promise<string[]>;
  downloadFile(messageId: string, fileKey: string): Promise<Buffer>;
  /** Optional: reads a Feishu/Lark cloud document (/docx/ or /wiki/) as Markdown or plain text. */
  readCloudDoc?(url: string): Promise<FeishuCloudDoc>;
};
