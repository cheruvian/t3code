import type { CDPSession, Page } from "playwright-core";
import * as Schema from "effect/Schema";
import { evaluate } from "./ServerBrowserPage.ts";

const decodeLogin = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({ username: Schema.String, password: Schema.NonEmptyString }),
  ),
);

const decodeForm = Schema.decodeUnknownSync(
  Schema.Struct({
    url: Schema.String,
    action: Schema.String,
    username: Schema.NonEmptyString,
    password: Schema.NonEmptyString,
    hidden: Schema.Array(Schema.Tuple([Schema.String, Schema.String])),
  }),
);

interface FormInput {
  tagName: string;
  name: string;
  type: string;
  value: string;
  autocomplete: string;
  readOnly: boolean;
  matches(selector: string): boolean;
  getClientRects(): ArrayLike<unknown>;
  form: {
    action: string;
    method: string;
    enctype: string;
    elements: ArrayLike<FormInput>;
  } | null;
}

function readSignInForm() {
  const { document, location } = globalThis as unknown as {
    document: { querySelectorAll(selector: string): ArrayLike<FormInput> };
    location: { href: string };
  };
  const visible = (element: FormInput) =>
    !element.matches(":disabled") && !element.readOnly && element.getClientRects().length > 0;
  const passwords = Array.from(document.querySelectorAll("input[type=password]")).filter(visible);
  if (passwords.length !== 1) return null;
  const [password] = passwords;
  const form = password?.form;
  if (
    !password?.name ||
    password.autocomplete === "new-password" ||
    !form ||
    form.method !== "post" ||
    form.enctype !== "application/x-www-form-urlencoded"
  )
    return null;
  const inputs = Array.from(form.elements).filter((input) => input.tagName === "INPUT");
  const usernames = inputs.filter(
    (input) => input.name && ["text", "email", "tel"].includes(input.type) && visible(input),
  );
  const explicit = usernames.filter((input) => input.autocomplete === "username");
  const username =
    explicit.length === 1 ? explicit[0] : usernames.length === 1 ? usernames[0] : undefined;
  if (!username || username.name === password.name) return null;
  return {
    url: location.href,
    action: form.action,
    username: username.name,
    password: password.name,
    hidden: inputs
      .filter((input) => input.type === "hidden" && input.name && !input.matches(":disabled"))
      .map((input) => [input.name, input.value]),
  };
}

export async function browserSignInForm(page: Page, cdp: CDPSession, origin: string) {
  if (!origin.startsWith("https://") || new URL(page.url()).origin !== origin) throw new Error();
  const form = decodeForm(
    await evaluate(cdp, { expression: `(${readSignInForm.toString()})()` }, 3_000),
  );
  if (form.url !== page.url() || new URL(form.url).origin !== origin) throw new Error();
  const action = new URL(form.action);
  if (action.origin !== origin || action.username || action.password) throw new Error();
  return { ...form, action };
}

export async function submitBrowserLogin(
  page: Page,
  cdp: CDPSession,
  origin: string,
  value: string,
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  const { action, ...form } = await browserSignInForm(page, cdp, origin);
  const login = decodeLogin(value);
  const body = new URLSearchParams();
  for (const [name, fieldValue] of form.hidden) body.append(name, fieldValue);
  body.set(form.username, login.username);
  body.set(form.password, login.password);
  signal.throwIfAborted();
  // Keep the password outside the page and never forward the POST through redirects.
  const response = await page.request.post(action.href, {
    headers: { "content-type": "application/x-www-form-urlencoded", origin, referer: form.url },
    data: body.toString(),
    maxRedirects: 0,
    maxRetries: 0,
    ignoreHTTPSErrors: false,
    timeout: 8_000,
  });
  let destination = form.url;
  try {
    if ([301, 302, 303].includes(response.status())) {
      const location = response.headers()["location"];
      if (!location) throw new Error();
      const redirect = new URL(location, action);
      if (redirect.origin !== origin || redirect.username || redirect.password) throw new Error();
      destination = redirect.href;
    } else if (!response.ok()) {
      throw new Error();
    }
  } finally {
    await response.dispose();
  }
  signal.throwIfAborted();
  if (page.url() !== form.url) throw new Error();
  await page.goto(destination, { waitUntil: "domcontentloaded", timeout: 8_000 });
}
