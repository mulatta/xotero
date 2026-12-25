import { useEffect, useId, useState } from "react";
import type { Member, UserId } from "../api/generated.ts";
import type { Team } from "../core/rights.ts";
import type { Client } from "../host/tab.ts";
import { Button } from "../ui/button.tsx";
import { afterPress } from "../ui/press.ts";
import { personOf } from "./groups.ts";
import { texts } from "./texts.ts";

export interface Members {
  readonly list: readonly Member[] | null;
  readonly isMissing: boolean;
  askAgain(): void;
}

export function useMembers(client: Client, { group, version }: Team, isReached: boolean): Members {
  const [list, setList] = useState<readonly Member[] | null>(null);
  const [isMissing, setIsMissing] = useState(false);
  const [tries, setTries] = useState(0);
  const asked = isReached ? `${version} ${tries}` : null;
  useEffect(() => {
    if (asked === null) {
      return;
    }
    let isOver = false;
    const show = (found: readonly Member[] | null) => {
      if (!isOver) {
        setIsMissing(found === null);
        setList((before) => found ?? before);
      }
    };
    void client.members(group).then((found) => afterPress(() => show(found)));
    return () => {
      isOver = true;
    };
  }, [client, group, asked]);
  return { list, isMissing, askAgain: () => setTries(tries + 1) };
}

function Person({ member, isMe }: { member: Member; isMe: boolean }) {
  const role = texts.sidebar.roles[member.role];
  return (
    <span className="person">
      <bdi>{personOf(member.displayName)}</bdi>
      <span className="about">{isMe ? texts.groups.you(role) : role}</span>
      <span className="group-id">{member.userID}</span>
    </span>
  );
}

export function MemberList({
  members: { list, isMissing, askAgain },
  account,
  picked,
  onPick,
}: {
  members: Members;
  account: UserId | null;
  picked: UserId | null;
  onPick: ((user: UserId) => void) | null;
}) {
  const name = useId();
  const said = texts.groups;
  return (
    <>
      {list !== null && (
        <ul className="people" aria-label={said.members}>
          {list.map((member) => (
            <li key={member.userID}>
              {onPick === null || member.role === "owner" ? (
                <Person member={member} isMe={member.userID === account} />
              ) : (
                <label>
                  <input
                    type="radio"
                    name={name}
                    checked={member.userID === picked}
                    onChange={() => onPick(member.userID)}
                  />
                  <Person member={member} isMe={member.userID === account} />
                </label>
              )}
            </li>
          ))}
        </ul>
      )}
      {(list === null || isMissing) && <p className="quiet">{said.noMembers}</p>}
      {isMissing && (
        <div className="group-actions">
          <Button variant="outline" onClick={askAgain}>
            {texts.tryAgain}
          </Button>
        </div>
      )}
    </>
  );
}
