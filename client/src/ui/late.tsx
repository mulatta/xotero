import { useLayoutEffect } from "react";
import type { Late, Part, WhyNot } from "../host/late.ts";
import { Button } from "./button.tsx";
import { useLive } from "./live.ts";
import { shared } from "./texts.ts";

export function useLate<T>(part: Late<T>): Part<T> {
  useLayoutEffect(() => void part.load(), [part]);
  return useLive(part.state) ?? { at: "coming" };
}

export function NotLoaded({ why, onAgain }: { why: WhyNot; onAgain: () => void }) {
  return (
    <>
      <p role="alert">{shared.notLoaded[why]}</p>
      {why === "another build" ? (
        <Button onClick={() => location.reload()}>{shared.reload}</Button>
      ) : (
        <Button onClick={onAgain}>{shared.tryAgain}</Button>
      )}
    </>
  );
}
