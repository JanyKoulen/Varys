import { describe, expect, it } from "vitest";
import { recipientsOf, sendsOnlyTo, spokenRecipients } from "../../src/chats/recipients.js";

const send = (toolInput: Record<string, unknown>) => ({
  toolName: "mcp__mail__send_email",
  toolInput,
});
const command = (text: string) => ({ toolName: "Bash", toolInput: { command: text } });

describe("sendsOnlyTo", () => {
  const anna = ["Anna Example <anna@example.com>", "+46 70 123 45 67"];

  it.each([
    ["her address", { to: ["anna@example.com"] }],
    ["her address, in capitals, as a link", { to: "mailto:ANNA@Example.com" }],
    ["her name and address", { to: '"Anna Example" <anna@example.com>' }],
    ["her name alone", { to: "anna  example" }],
    ["her number, written nationally", { phone: "070 123 45 67" }],
    ["her number, with 00", { recipient: { number: "0046701234567" } }],
    ["her number twice", { recipients: ["+46701234567", "tel:+46 70 123 45 67"] }],
    ["her, from the user", { from: "me@example.com", sender: "Me", to: "anna@example.com" }],
  ])("lets through a send to %s", (_case, input) => {
    expect(sendsOnlyTo(send(input), anna)).toBe(true);
  });

  it.each([
    ["someone else", { to: "mallory@example.com" }],
    ["her name with another address", { to: "Anna Example <mallory@example.com>" }],
    ["her and someone else", { to: "anna@example.com, mallory@example.com" }],
    ["a copy to someone else", { to: "anna@example.com", cc: ["mallory@example.com"] }],
    ["a number that only ends like hers", { phone: "+1 701 234 567" }],
    ["another name", { to: "Anna Other" }],
    ["a thread", { to: "anna@example.com", threadId: "t1" }],
    ["a draft", { draftId: "d1" }],
    ["a group chat", { group_id: "g1", text: "Hi" }],
    ["nobody named", { subject: "Door", body: "Mail anna@example.com" }],
  ])("asks about a send to %s", (_case, input) => {
    expect(sendsOnlyTo(send(input), anna)).toBe(false);
  });

  it("reads a command by the addresses and numbers in it", () => {
    expect(sendsOnlyTo(command("send-text --to +46701234567 'Door is open'"), anna)).toBe(true);
    expect(sendsOnlyTo(command("send-mail anna@example.com < note.txt"), anna)).toBe(true);
    expect(sendsOnlyTo(command("send-text --to +15550100 'Door is open'"), anna)).toBe(false);
    expect(sendsOnlyTo(command("send-mail anna@example.com --bcc mallory@example.com"), anna)).toBe(
      false,
    );
    // A name alone in a command can't be told from the message's own words.
    expect(sendsOnlyTo(command('send-text --to "Anna Example" "Hi"'), anna)).toBe(false);
  });

  it("reads a national number by the country of the number the user said yes to", () => {
    expect(sendsOnlyTo(send({ phone: "070 123 45 67" }), ["+46 70 123 45 67"])).toBe(true);
    expect(sendsOnlyTo(send({ phone: "070-1234567" }), ["070 123 45 67"])).toBe(true);
    // Without a country code in the yes, any country's +… 70 123 45 67 might be someone else.
    expect(sendsOnlyTo(send({ phone: "+44 70 123 45 67" }), ["070 123 45 67"])).toBe(false);
  });

  it("matches a name or handle only by itself", () => {
    expect(sendsOnlyTo(send({ channel: "#door" }), ["#door"])).toBe(true);
    expect(sendsOnlyTo(send({ user: "@anna" }), ["anna"])).toBe(true);
    expect(sendsOnlyTo(send({ to: "anna@example.com" }), ["Anna"])).toBe(false);
  });
});

describe("recipientsOf", () => {
  it("finds who a send names, however deep", () => {
    expect(
      recipientsOf("mcp__chat__send", { message: { to: [{ email: "a@example.com" }] } }),
    ).toEqual(["a@example.com"]);
    expect(recipientsOf("mcp__chat__send", { text: "Hi" })).toBeUndefined();
  });
});

describe("spokenRecipients", () => {
  it("says each name with its address", () => {
    expect(spokenRecipients(["Anna Example <anna@example.com>", "+46 70 123 45 67"])).toBe(
      "Anna Example, anna@example.com and +46 70 123 45 67",
    );
  });
});
