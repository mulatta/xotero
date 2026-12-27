import { useState } from "react";
import type { AccountDir } from "../host/disk.ts";
import type { Live } from "../host/tab.ts";
import { Button } from "../ui/button.tsx";
import { useLive } from "../ui/live.ts";
import { shared } from "../ui/texts.ts";
import type { Frame, Place } from "./place.ts";
import { texts } from "./texts.ts";

type At<K extends Place["at"]> = Extract<Place, { at: K }>;

const nobody: Live<number> = { get: () => 0, subscribe: () => () => {} };

function Told({
  place: { news, isLeft = false, staying: others = nobody },
}: {
  place: At<"sign in"> | At<"choose">;
}) {
  const staying = useLive(others) ?? 0;
  if (news === null && !isLeft) {
    return null;
  }
  const isDeleted = news?.is === "signed out" || news?.is === "deleted";
  const lost = news?.is === "deleted" && news.lost.changes + news.lost.files > 0 ? news.lost : null;
  return (
    <p className="told" role="alert">
      {news !== null && !(isLeft && isDeleted) && texts.news[news.is]} {isLeft && texts.news.left}{" "}
      {lost && texts.news.lost(lost)} {staying > 0 && texts.news.staying(staying)}
    </p>
  );
}

export function Starting() {
  return (
    <main className="entry" aria-busy="true">
      <p role="status">{texts.starting}</p>
    </main>
  );
}

export function NotSetUp({ place, frame }: { place: At<"not set up">; frame: Frame }) {
  return (
    <main className="entry">
      <h1>{texts.notSetUp.title}</h1>
      <p>{texts.notSetUp[place.why]}</p>
      <Button onClick={() => void frame.begin()}>{shared.tryAgain}</Button>
    </main>
  );
}

export function Shut({ place }: { place: At<"shut"> }) {
  const { title, text, newer, reason } = texts.shut;
  return (
    <main className="entry">
      <h1>{title}</h1>
      <p>{place.isReplaced ? newer : text}</p>
      {!place.isReplaced && (
        <p className="quiet">
          {reason} {place.reason}
        </p>
      )}
      <Button onClick={() => location.reload()}>
        {place.isReplaced ? texts.actions.reload : shared.tryAgain}
      </Button>
    </main>
  );
}

function Box() {
  const { box, ticked, unticked, risk } = texts.signIn;
  return (
    <section className="box">
      <p>{box}</p>
      <ul>
        <li>{ticked}</li>
        <li>{unticked}</li>
      </ul>
      <p>{risk}</p>
    </section>
  );
}

function SignInButton({ frame, variant, text }: { frame: Frame; variant?: "ghost"; text: string }) {
  const [isAsking, setIsAsking] = useState(false);
  const signIn = async () => {
    setIsAsking(true);
    await frame.signIn();
    setIsAsking(false);
  };
  return (
    <Button variant={variant} disabled={isAsking} onClick={signIn}>
      {text}
    </Button>
  );
}

export function SignIn({ place, frame }: { place: At<"sign in">; frame: Frame }) {
  const { title, text, noCopy, button } = texts.signIn;
  return (
    <main className="entry">
      <h1>{title}</h1>
      <Told place={place} />
      <p>{text}</p>
      {place.canStore ? <Box /> : <p className="box">{noCopy}</p>}
      <SignInButton frame={frame} text={button} />
    </main>
  );
}

export function Choose({ place, frame }: { place: At<"choose">; frame: Frame }) {
  const { title, text } = texts.choose;
  return (
    <main className="entry">
      <h1>{title}</h1>
      <Told place={place} />
      <p>{text}</p>
      <ul className="accounts">
        {place.here.map((account: AccountDir) => (
          <li key={account}>
            <Button variant="outline" onClick={() => void frame.open(account)}>
              {texts.account(account)}
            </Button>
          </li>
        ))}
      </ul>
      <SignInButton frame={frame} variant="ghost" text={texts.signIn.other} />
    </main>
  );
}
