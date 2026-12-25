import "./host/trusted.ts";
import { createRoot } from "react-dom/client";
import { App } from "./frame/app.tsx";
import { Caught } from "./frame/caught.tsx";
import { frame } from "./frame/place.ts";
import { updates } from "./frame/update.ts";
import { watchPresses } from "./ui/press.ts";

const build = document.querySelector<HTMLMetaElement>("meta[name=build]")?.content ?? "";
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
createRoot(root).render(
  <Caught>
    <App frame={shown} updates={updates(build, () => !isOnlyInTab())} />
  </Caught>,
);
void shown.begin();
