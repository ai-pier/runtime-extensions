import { isAbsolute, normalize } from 'node:path';

export const pierAttachmentHeader =
  '[Attached images — please call read_file on each path to inspect them:]';

export function formatPromptWithImagePaths(text: string, imagePaths: readonly string[]): string {
  if (!imagePaths.length) return text;
  const trimmed = text.trim();
  const list = imagePaths.map((p) => `- ${p}`).join('\n');
  const block = `${pierAttachmentHeader}\n${list}`;
  return trimmed ? `${trimmed}\n\n${block}` : block;
}

export function extractUserInput(rawContent: string): { text: string; uploadedImages: string[] } {
  let text = rawContent;
  const requestMatch = /<USER_REQUEST>\r?\n?([\s\S]*?)\r?\n?<\/USER_REQUEST>/.exec(rawContent);
  if (requestMatch) {
    text = requestMatch[1].trim();
  } else {
    text = rawContent
      .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/g, '')
      .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/g, '')
      .trim();
  }

  const uploadedImages: string[] = [];
  const metaMatch = /<ADDITIONAL_METADATA>([\s\S]*?)<\/ADDITIONAL_METADATA>/.exec(rawContent);
  if (metaMatch) {
    const uploadSection = /The user has uploaded \d+ image\(s\):([\s\S]*?)(?:\n\n|$)/.exec(
      metaMatch[1],
    );
    if (uploadSection) {
      for (const line of uploadSection[1].split(/\r?\n/)) {
        const entry = /^-\s+(.+)$/.exec(line.trim());
        if (entry && isAbsolute(entry[1])) uploadedImages.push(normalize(entry[1]));
      }
    }
  }

  const headerIdx = text.indexOf(pierAttachmentHeader);
  if (headerIdx >= 0) {
    const before = text.slice(0, headerIdx).trimEnd();
    const afterBlock = text.slice(headerIdx + pierAttachmentHeader.length);
    const trailing: string[] = [];
    let parsingPaths = true;
    for (const rawLine of afterBlock.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (parsingPaths && !line) continue;
      if (parsingPaths) {
        const entry = /^-\s+(.+)$/.exec(line);
        if (entry && isAbsolute(entry[1])) {
          const normalized = normalize(entry[1]);
          if (!uploadedImages.includes(normalized)) uploadedImages.push(normalized);
          continue;
        }
        parsingPaths = false;
      }
      trailing.push(rawLine);
    }
    text = [before, trailing.join('\n').trim()].filter(Boolean).join('\n\n').trim();
  }

  return { text, uploadedImages };
}
