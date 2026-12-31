/** Whether a click on a web link stays in the Mac app or goes to the default browser. */
import { useState } from "react";
import { linksInApp, setLinksInApp, webTabs } from "../lib/web-links";
import { ToggleSwitch } from "./ToggleSwitch";

export function WebLinksRow({ className }: { className: string }) {
  const available = webTabs() !== null;
  const [checked, setChecked] = useState(linksInApp);
  return (
    <div className={className} data-control-id="ctrl-messages-web-links" tabIndex={-1}>
      <div>
        <div className="gm-setting-label">Open web links in Gomsoon</div>
        <div className="gm-setting-desc">
          Show web pages beside the chat. Turn off to use your default browser. Right-click a link to choose each time.
          {!available && " Available in the Mac app."}
        </div>
      </div>
      <ToggleSwitch label="Open web links in Gomsoon" checked={available && checked} disabled={!available}
        onChange={next => { setLinksInApp(next); setChecked(next); }} />
    </div>
  );
}
