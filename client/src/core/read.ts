import type { Notice, Settled } from "./db.ts";
import type { Around, Orders, Query } from "./question.ts";
import * as questions from "./questions.ts";

type Questions = typeof questions;
type Ask = keyof Questions;
type Asked<K extends Ask> = Extract<Parameters<Questions[K]["answer"]>[1], { readonly ask: K }>;

export type Question = { [K in Ask]: Asked<K> }[Ask];
export type Answer<Q extends Question> = ReturnType<Questions[Q["ask"]]["answer"]>;

const queries: Record<Ask, Query<never, unknown>> = questions;

export function answer<Q extends Question>(
  look: Settled,
  question: Q,
  orders: Orders,
  around: Around,
): Answer<Q> {
  return queries[question.ask].answer(look, question as never, orders, around) as Answer<Q>;
}

export const concerns = (question: Question, notice: Notice): boolean =>
  queries[question.ask].concerns(question as never, notice);
