import { useEffect } from "react";
import { Alert } from "../ui/alert.tsx";
import { Button } from "../ui/button.tsx";
import { useLive } from "../ui/live.ts";
import { Choose, NotSetUp, Shut, SignIn, Starting } from "./entry.tsx";
import { Library } from "./library.tsx";
import type { Frame, Place } from "./place.ts";
import { texts } from "./texts.ts";
import type { Updates } from "./update.ts";

function Entry({ place, frame }: { place: Exclude<Place, { at: "open" }>; frame: Frame }) {
  switch (place.at) {
    case "starting":
      return <Starting />;
    case "not set up":
      return <NotSetUp place={place} frame={frame} />;
    case "sign in":
      return <SignIn place={place} frame={frame} />;
    case "choose":
      return <Choose place={place} frame={frame} />;
    case "shut":
      return <Shut place={place} />;
  }
}

export function App({ frame, updates }: { frame: Frame; updates: Updates }) {
  const place: Place = useLive(frame.place) ?? { at: "starting" };
  const stage = useLive(updates.stage);
  const isStored = place.at === "open" && place.state.get()?.stored === true;
  useEffect(() => updates.start(), [updates]);
  useEffect(() => {
    if (isStored) {
      void updates.store();
    }
  }, [isStored, updates]);

  if (place.at === "open") {
    return <Library place={place} frame={frame} updates={updates} />;
  }
  const { update, late } = texts.notices;
  return (
    <>
      <Entry place={place} frame={frame} />
      {stage === "ready" && (
        <div className="offer">
          <Alert
            tone="plain"
            title={update.title}
            actions={<Button onClick={updates.take}>{texts.actions.update}</Button>}
          />
        </div>
      )}
      {stage === "late" && (
        <div className="offer">
          <Alert
            tone="warning"
            title={late.title}
            actions={<Button onClick={() => location.reload()}>{texts.actions.reload}</Button>}
          >
            <p>{late.text}</p>
          </Alert>
        </div>
      )}
    </>
  );
}
