import remarkGfm from "remark-gfm";
import { remarkKoreanEmphasis } from "./koreanEmphasis";

/** Every place that renders an answer or a document uses this one list, so the same text looks the same everywhere. */
export const MARKDOWN_PLUGINS = [remarkGfm, remarkKoreanEmphasis];
