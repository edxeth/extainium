// The page the service worker opens for an MCP install (lib/mcp-install.js): it
// takes the request its URL's token names, runs it with the lib's operations,
// shows the outcome and reports it. A reload finds no request and installs nothing.
import { installReleaseWithToken, installUpdate, runBeforeDeadline } from "./lib/manager.js";
import { REPORT_RESULT, TAKE_REQUEST, errorParts } from "./lib/mcp-install.js";
import { friendly } from "./friendly.js";
import { startTheme } from "./theme.js";

const $ = (id) => document.getElementById(id);
const token = location.hash.slice(1);
const show = (text) => { $("status").textContent = text; };

function outcome(result) {
  if (!result) return "Nothing was handed to the browser: there is no update to install now.";
  if (result.securityReview) return "The package scan requires review in Extainium. Nothing was handed to the browser.";
  if (result.accessReview) return `${result.name} ${result.version} wants new access. Review it in Extainium.`;
  return `${result.name} ${result.version} was handed to the browser. Confirm its prompt if it is open.`;
}

async function run({ key, release, tag, deadline }) {
  $("key").textContent = tag ? `${key} ${tag}` : key;
  try {
    const result = await (release
      ? runBeforeDeadline(deadline, installReleaseWithToken, key, tag, show)
      : runBeforeDeadline(deadline, installUpdate, key, show));
    show(outcome(result));
    return { result };
  } catch (e) {
    const { text, detail } = friendly(e);
    show("");
    $("error").textContent = text;
    $("detail").textContent = detail;
    return { error: errorParts(e) }; // the tool call fails with it
  }
}

startTheme({ observe: false });
const request = await chrome.runtime.sendMessage({ type: TAKE_REQUEST, token });
if (request) await chrome.runtime.sendMessage({ type: REPORT_RESULT, token, ...(await run(request)) });
else show("This install request was already used or has ended. Nothing was installed.");
