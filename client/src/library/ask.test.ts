import { expect, test } from "vitest";
import { newest } from "./ask.ts";

test("only the newest question is asked after the one that is out", async () => {
  const asked: string[] = [];
  const answers: ((answer: string) => void)[] = [];
  const heard: string[] = [];
  const want = newest(
    (question: string) => {
      asked.push(question);
      return new Promise<string>((done) => answers.push(done));
    },
    (question, answer, wanted) => heard.push(`${question}: ${answer}, ${wanted}`),
  );
  void want("p");
  void want("pr");
  const last = want("pro");
  expect(asked).toEqual(["p"]);
  answers[0]?.("all");
  await expect.poll(() => asked).toEqual(["p", "pro"]);
  answers[1]?.("some");
  await last;
  await expect.poll(() => heard).toEqual(["p: all, pro", "pro: some, pro"]);
  void want("prot");
  expect(asked).toEqual(["p", "pro", "prot"]);
});
