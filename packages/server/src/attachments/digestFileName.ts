import { commentContentSha256Schema } from "../comments/schemas.js";

export function digestFileName(value: string): string {
  return Buffer.from(commentContentSha256Schema.parse(value), "hex").toString("hex");
}
