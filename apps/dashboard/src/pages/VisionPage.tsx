import React from "react";
import visionSource from "./vision/vision.md?raw";

const BOLD_MARKER = "**";

export type VisionBlock =
  | { type: "h1" | "h2" | "paragraph"; text: string }
  | { type: "list"; items: string[] };

export function parseVision(source: string): VisionBlock[] {
  const blocks: VisionBlock[] = [];
  let list: string[] | undefined;

  for (const line of source.split("\n")) {
    if (line.startsWith("- ")) {
      if (!list) {
        list = [];
        blocks.push({ type: "list", items: list });
      }
      list.push(line.slice(2));
      continue;
    }

    list = undefined;
    if (!line.trim()) continue;
    if (line.startsWith("### ")) {
      blocks.push({ type: "h1", text: line.slice(4) });
    } else if (line.startsWith("#### ")) {
      blocks.push({ type: "h2", text: line.slice(5) });
    } else {
      blocks.push({ type: "paragraph", text: line });
    }
  }

  return blocks;
}

function inlineText(text: string): React.ReactNode[] {
  const parts = text.split(BOLD_MARKER);
  return parts.map((part, index) => {
    if (index % 2 === 0) return part;
    if (index === parts.length - 1) return BOLD_MARKER + part;
    return <strong key={index}>{part}</strong>;
  });
}

export function VisionContent({ source }: { source: string }) {
  return <>{parseVision(source).map((block, index) => {
    switch (block.type) {
      case "h1": return <h1 key={index}>{inlineText(block.text)}</h1>;
      case "h2": return <h2 key={index}>{inlineText(block.text)}</h2>;
      case "paragraph": return <p key={index}>{inlineText(block.text)}</p>;
      case "list": return (
        <ul key={index}>
          {block.items.map((item, itemIndex) => <li key={itemIndex}>{inlineText(item)}</li>)}
        </ul>
      );
    }
  })}</>;
}

export function VisionPage() {
  return (
    <div className="min-h-screen bg-[#050a0e] py-12 px-4">
      <article className="mx-auto max-w-3xl prose-pcc font-sans text-white/75 leading-[1.75]
        [&_h1]:text-[#6effc0] [&_h1]:text-[2rem] [&_h1]:font-bold [&_h1]:mt-10 [&_h1]:mb-4 [&_h1]:leading-[1.25] [&_h1]:font-display
        [&_h2]:text-[#3b82f6] [&_h2]:text-[1.4rem] [&_h2]:font-semibold [&_h2]:mt-8 [&_h2]:mb-3 [&_h2]:pb-[0.4rem] [&_h2]:border-b [&_h2]:border-white/[0.06] [&_h2]:font-display
        [&_p]:mb-4 [&_strong]:text-white/90 [&_strong]:font-semibold
        [&_ul]:pl-6 [&_ul]:mb-4 [&_ul]:list-disc [&_li]:mb-[0.35rem]">
        <VisionContent source={visionSource} />
      </article>
    </div>
  );
}
