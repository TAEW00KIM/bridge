import { tr, type Lang } from "../i18n";
import type { ConnectorId, TelegramView } from "../types";

export const isConnector = (v: unknown): v is ConnectorId => v === "slack" || v === "telegram";

export const connectorName = (id: ConnectorId, lang: Lang) => (id === "slack" ? tr("슬랙", "Slack", lang) : tr("텔레그램", "Telegram", lang));

/** Where a bot's Telegram connection stands, in one line. */
export function telegramStateText(v: Pick<TelegramView, "state" | "detail" | "account">, lang: Lang): string {
  if (v.detail) return v.detail;
  if (v.state === "connected") return tr(`@${v.account}에 연결되어 있습니다.`, `Connected to @${v.account}.`, lang);
  return v.state === "connecting" ? tr("연결하는 중입니다.", "Connecting.", lang) : tr("멈춰 있습니다.", "Stopped.", lang);
}

/** What the user has to do before this bot's results can go to Telegram, or "". */
export function telegramGap(v: TelegramView | undefined, lang: Lang): string {
  const until = tr(" 그 전에는 결과가 Bridge에만 남습니다.", " Until then results stay in Bridge.", lang);
  if (!v) return tr("이 봇은 아직 텔레그램에 연결되지 않았습니다. 봇 설정에서 연결해 주세요.", "This bot is not connected to Telegram yet. Connect it in the bot settings.", lang) + until;
  if (v.allowedUsers.length === 0) return tr("이 봇의 텔레그램에 연결한 사람이 없습니다. 봇 설정에서 내 텔레그램을 연결해 주세요.", "Nobody has joined this bot's Telegram yet. Connect yours in the bot settings.", lang) + until;
  if (v.state === "error") return tr("이 봇의 텔레그램 연결이 멈춰 있습니다. 봇 설정에서 확인해 주세요.", "This bot's Telegram connection has stopped. Check it in the bot settings.", lang) + until;
  // Connected, but it does not answer there (company work).
  if (v.state === "connected" && v.detail) return v.detail;
  if (v.talked) return "";
  const where = v.account ? `@${v.account}` : tr("이 봇", "this bot", lang);
  return tr(`텔레그램에서 ${where}에게 먼저 아무 말이나 보내 주세요.`, `Send ${where} any message in Telegram first.`, lang) + until;
}
