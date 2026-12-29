import { domainToASCII, domainToUnicode } from "node:url";

const MAX_LENGTH = 1_000;
const LOCAL_PART = /^[^\s\ufffd\p{C}\p{Default_Ignorable_Code_Point}@,;:<>()[\]"\\]+$/u;
const DOMAIN = /^(?!.*\p{Default_Ignorable_Code_Point})[\p{L}\p{M}\p{N}_-]+(?:\.[\p{L}\p{M}\p{N}_-]+)*$/u;
const NUMERIC_HOST = /(?:^|\.)(?:\d+|0x[0-9a-f]*)$/i;
const QUOTED_NAME = /^"(?:[^"\\]|\\.)*"$/;
const PLAIN_NAME = /^[^"<>@,;:()\\]*$/;
/** A comment that every parser reads the same way: one level, with nothing in it that could look like syntax. */
const SIMPLE_COMMENT = /\([^()"\\<>@,;:]*\)$/;

/**
 * Returns an address in the exact form to send to, or undefined when the text is anything but one bare address. The
 * domain comes back in lower-case ASCII. Anything that a later step could turn into a different address is refused.
 */
function bareAddress(text: string): string | undefined {
  const [local = "", domain = "", ...others] = text.split("@");
  if (others.length > 0 || !LOCAL_PART.test(local) || !DOMAIN.test(domain) || NUMERIC_HOST.test(domain)) return undefined;
  if (text.normalize("NFKC") !== text) return undefined;
  const ascii = domainToASCII(domain);
  const unicode = domainToUnicode(ascii);
  // Encoded domains must decode to an ordinary name and encode back to the same text.
  if (!ascii || /(?:^|\.)xn--/.test(unicode) || !DOMAIN.test(unicode) || unicode.normalize("NFKC") !== unicode || domainToASCII(unicode) !== ascii) return undefined;
  if (/^[\x21-\x7e]+$/.test(domain) && ascii !== domain.toLowerCase()) return undefined;
  return `${local}@${ascii}`;
}

/**
 * Splits "name <address>" or a bare address. The name must be one quoted string, plain words, or the address again,
 * which some mail programs write there.
 */
function addressOf(text: string): string | undefined {
  if (!text.endsWith(">")) return bareAddress(text);
  const start = text.lastIndexOf("<");
  if (start < 0) return undefined;
  const name = text.slice(0, start).trim();
  const inner = text.slice(start + 1, -1).trim();
  return QUOTED_NAME.test(name) || PLAIN_NAME.test(name) || name === inner ? bareAddress(inner) : undefined;
}

/** Returns the address in a recipient entry that a caller wrote, or undefined unless it is exactly one. */
export function recipientAddress(entry: string): string | undefined {
  return entry.length > MAX_LENGTH || /[\r\n\0]/.test(entry) ? undefined : addressOf(entry.trim());
}

/** What a caller may know about who sent a message. The gateway never sends to this address by itself. */
export interface SenderInfo {
  address?: string;
  /** Present when the message is unusual, so the address may not be the real sender. */
  warning?: string;
}

/**
 * Describes the sender for a caller that has to name the recipient of a reply. Mail programs disagree about unusual From
 * lines, so the address comes without a warning only when the line is an ordinary one and the mail parser agrees.
 * `shown` is the decoded text that a mail program displays.
 */
export function describeSender(fromLine: string | undefined, parsedSender: string | undefined, shown = ""): SenderInfo {
  const agreed = agreedSender(fromLine, parsedSender);
  if (agreed && !misleads(shown, [agreed, parsedSender!])) return { address: agreed };
  if (agreed) return { address: agreed, warning: MISLEADING_NAME };
  const address = parsedSender === undefined ? undefined : recipientAddress(parsedSender);
  return address
    ? { address, warning: "The From line is unusual. This address may not be the real sender. Confirm it before you reply." }
    : { warning: "This message does not have one clear sender. Confirm the address before you reply." };
}

/** Says that only the shown name is misleading. The address itself is certain. */
export const MISLEADING_NAME = "The sender's name shows another address, or hides the order of its letters. Confirm the address before you reply.";

/** Tells whether the name shows an address that is not the sender's, or changes the order in which text is shown. */
function misleads(shown: string, senders: string[]): boolean {
  if (/[\u202a-\u202e\u2066-\u2069]/.test(shown)) return true;
  const plain = (text: string) => text.replace(/\p{Default_Ignorable_Code_Point}/gu, "").normalize("NFKC").toLowerCase();
  const bare = (text: string) => text.replace(/^['.]|['.]$/g, "");
  const own = new Set(senders.map((sender) => bare(plain(sender))));
  // Some programs write the address in single quotes, or an at sign before it.
  const isOwn = (text: string) => {
    const value = bare(text);
    return own.has(value) || (value.startsWith("@") && own.has(value.slice(1)));
  };
  const isOther = (text: string) => {
    const word = bare(text);
    const at = word.search(/[^@]@/) + 1;
    return at > 0 && !isOwn(word) && /[.\u3002][\p{L}\p{N}]/u.test(word.slice(at));
  };
  // A vertical bar may join the sender's own address to a word, but in any other place it may pass for a letter.
  return plain(shown).split(/[\s<>"(),;:[\]]+/).some((part) =>
    isOther(part) && isOther(part.split("|").filter((piece) => !isOwn(piece)).join("|")));
}

function agreedSender(fromLine: string | undefined, parsedSender: string | undefined): string | undefined {
  if (fromLine === undefined || parsedSender === undefined || fromLine.length > MAX_LENGTH) return undefined;
  const line = fromLine.trim();
  const withoutComment = line.replace(SIMPLE_COMMENT, "").trim();
  let address = addressOf(withoutComment);
  if (!address && withoutComment === line && line.endsWith(">")) {
    // A comment may also stand between the name and the address.
    const start = line.lastIndexOf("<");
    address = addressOf(`${line.slice(0, Math.max(0, start)).trim().replace(SIMPLE_COMMENT, "")}${line.slice(start)}`);
  }
  return address && address === bareAddress(parsedSender) ? address : undefined;
}
