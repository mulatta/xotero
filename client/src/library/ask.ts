import { useRef } from "react";
import type { Answer, Question } from "../core/read.ts";
import type { Client } from "../host/tab.ts";

export function ask<Q extends Question>(client: Client, question: Q): Promise<Answer<Q>> {
  const live = client.watch(question);
  return new Promise((done) => {
    const stop = live.subscribe(() => {
      const answer = live.get();
      if (answer !== undefined) {
        queueMicrotask(() => stop());
        done(answer);
      }
    });
  });
}

export function newest<Q, A>(
  answerOf: (question: Q) => Promise<A>,
  hear: (question: Q, answer: A, wanted: Q) => void,
): (question: Q) => Promise<void> {
  let wanted: Q;
  let isAsking = false;
  return async (next) => {
    wanted = next;
    if (isAsking) {
      return;
    }
    isAsking = true;
    let question: Q;
    do {
      question = wanted;
      hear(question, await answerOf(question), wanted);
    } while (question !== wanted);
    isAsking = false;
  };
}

export function useLast<T>(value: T | undefined): T | undefined {
  const last = useRef(value);
  if (value !== undefined) {
    last.current = value;
  }
  return last.current;
}
