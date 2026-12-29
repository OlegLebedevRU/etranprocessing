export type AssistantExtension = {
  id: string;
  title: string;
  version: number;
  description: string;
  functions: string[];
  examples: string[];
  denial: string | null;
};

export function extensionInput(text: string, catalog: AssistantExtension[]) {
  // Only an explicit first token in the operator's draft can select an extension.
  const input = text.trimStart();
  const mention = /^@(\S*)(?:\s+|$)/u.exec(input);
  const name = mention?.[1].toLowerCase();
  const matches = catalog.filter(item => !name || item.title.toLowerCase().startsWith(name));
  const exact = matches.filter(item => item.title.toLowerCase() === name);
  return {
    mentioned: !!mention,
    matches,
    selected: exact.length === 1 ? exact[0] : undefined,
    question: input.slice(mention?.[0].length ?? 0).trim(),
  };
}
