import { openai } from "./openai-client";

const MODEL = process.env.OPENAI_POLICY_MODEL?.trim() || "gpt-5.6-terra";

/** One bounded model call that turns an operator's words into JSON text. */
export async function completeRulesJson(system: string, user: string): Promise<string> {
  const completion = await openai.chat.completions.create(
    {
      model: MODEL,
      max_completion_tokens: 8192,
      messages: [
        { role: "system", content: system },
        { role: "user", content: user },
      ],
    },
    { timeout: 60_000, maxRetries: 0 },
  );
  return completion.choices[0]?.message?.content ?? "";
}
