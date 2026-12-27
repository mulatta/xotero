import "./host/trusted.ts";
import { createRoot } from "react-dom/client";
import { App } from "./frame/app.tsx";
import { Caught } from "./frame/caught.tsx";
import { frame } from "./frame/place.ts";
import { updates } from "./frame/update.ts";
import { ownBuild } from "./host/late.ts";
import { watchInputs } from "./ui/inputs.ts";
import { watchPresses } from "./ui/press.ts";

const shown = frame();
const isOnlyInTab = () => {
  const place = shown.place.get();
  return place?.at === "open" && place.state.get()?.stored === false;
};
const root = document.getElementById("root");
if (root === null) {
  throw new Error("the page has no root");
}
watchPresses(window);
watchInputs(window);
createRoot(root).render(
  <Caught>
    <App frame={shown} updates={updates(ownBuild(), () => !isOnlyInTab())} />
  </Caught>,
);
void shown.begin();
