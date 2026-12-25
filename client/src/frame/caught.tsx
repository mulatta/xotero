import { Component, type ReactNode } from "react";
import { Button } from "../ui/button.tsx";
import { texts } from "./texts.ts";

interface State {
  readonly why: string | null;
}

export class Caught extends Component<{ children: ReactNode }, State> {
  override state: State = { why: null };

  static getDerivedStateFromError(failure: unknown): State {
    return { why: String(failure) };
  }

  override render(): ReactNode {
    const { why } = this.state;
    if (why === null) {
      return this.props.children;
    }
    const { title, text, reason } = texts.caught;
    return (
      <main className="entry">
        <h1>{title}</h1>
        <p role="alert">{text}</p>
        <p className="quiet">
          {reason} {why}
        </p>
        <Button onClick={() => location.reload()}>{texts.actions.reload}</Button>
      </main>
    );
  }
}
