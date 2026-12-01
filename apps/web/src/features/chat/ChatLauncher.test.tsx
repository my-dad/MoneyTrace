/** @vitest-environment jsdom */

import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import axe from "axe-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFixtureCommands } from "../../shared/fixture-commands";
import { createFixtureReadModels } from "../../shared/fixtures/fixture-read-models";
import { FIXTURE_FOLLOW_UPS, FIXTURE_NOW_MS, FIXTURE_SOURCE_EVENTS } from "../../shared/fixtures/household";
import { ChatLauncher, openQuestionCount, useChatOpener, waitingCount } from "./ChatLauncher";

function PasteButton() {
  const opener = useChatOpener();
  return opener === null ? null : (
    <button type="button" onClick={() => { opener.openChat("paste"); }}>
      Paste from the page
    </button>
  );
}

function CountButton() {
  const opener = useChatOpener();
  return opener === null ? null : (
    <button type="button" onClick={() => { opener.openChat("cashCount"); }}>
      Count from the page
    </button>
  );
}

afterEach(cleanup);

const open = () =>
  render(
    <main>
      <button type="button">Dashboard control</button>
      <ChatLauncher gateway={createFixtureReadModels()} commands={createFixtureCommands()} nowMs={FIXTURE_NOW_MS} />
    </main>,
  );

describe("ChatLauncher", () => {
  it("opened to paste, the message box has the focus, and closing returns it to the page", () => {
    render(
      <ChatLauncher gateway={createFixtureReadModels()} commands={createFixtureCommands()} nowMs={FIXTURE_NOW_MS}>
        <PasteButton />
      </ChatLauncher>,
    );
    const pageButton = screen.getByRole("button", { name: "Paste from the page" });
    pageButton.focus();
    fireEvent.click(pageButton);
    const dialog = screen.getByRole("dialog", { name: "Chat" });
    expect(document.activeElement).toBe(within(dialog).getByLabelText("Message MoneyTrace"));
    fireEvent.keyDown(dialog, { key: "Escape" });
    expect(document.activeElement).toBe(pageButton);
  });

  it("tells the page how many questions are waiting", () => {
    function Waiting() {
      const opener = useChatOpener();
      return <p>waiting {String(opener?.waiting)}</p>;
    }
    render(
      <ChatLauncher gateway={createFixtureReadModels()} commands={createFixtureCommands()} nowMs={FIXTURE_NOW_MS}>
        <Waiting />
      </ChatLauncher>,
    );
    expect(screen.getByText(`waiting ${String(waitingCount(FIXTURE_FOLLOW_UPS, FIXTURE_SOURCE_EVENTS, FIXTURE_NOW_MS))}`)).toBeTruthy();
  });

  it("lets the page open the chat straight on the cash count", () => {
    render(
      <ChatLauncher gateway={createFixtureReadModels()} commands={createFixtureCommands()} nowMs={FIXTURE_NOW_MS}>
        <CountButton />
      </ChatLauncher>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Count from the page" }));
    const dialog = screen.getByRole("dialog", { name: "Chat" });
    expect(within(dialog).getByText("How much cash do you have right now?")).toBeTruthy();
  });

  it("outside a launcher there is no opener", () => {
    render(<CountButton />);
    expect(screen.queryByRole("button", { name: "Count from the page" })).toBeNull();
  });

  it("opens, traps focus, closes on Escape and returns focus", () => {
    open();
    const button = screen.getByRole("button", { name: /Open chat/ });
    button.focus();
    fireEvent.click(button);
    const dialog = screen.getByRole("dialog", { name: "Chat" });
    expect(dialog.contains(document.activeElement)).toBe(true);
    fireEvent.keyDown(dialog, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: /Open chat/ }));
  });

  it("closes with the close button", () => {
    open();
    fireEvent.click(screen.getByRole("button", { name: /Open chat/ }));
    fireEvent.click(screen.getByRole("button", { name: "Close chat" }));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("badge counts open and expired-snooze questions", () => {
    expect(openQuestionCount(FIXTURE_FOLLOW_UPS, FIXTURE_NOW_MS)).toBe(2);
    expect(openQuestionCount(FIXTURE_FOLLOW_UPS, Date.parse("2026-12-02T00:00:00+06:00"))).toBe(3);
  });

  it("badge also counts messages waiting for the user to confirm or answer", () => {
    const waitingEvents = FIXTURE_SOURCE_EVENTS.filter(
      (e) => e.status === "pending" && (e.pendingReason === "awaitingClarification" || e.pendingReason === "aiQuestion"),
    ).length;
    expect(waitingEvents).toBeGreaterThan(0);
    expect(waitingCount(FIXTURE_FOLLOW_UPS, FIXTURE_SOURCE_EVENTS, FIXTURE_NOW_MS)).toBe(2 + waitingEvents);
    open();
    expect(screen.getByRole("button", { name: `Open chat, ${String(2 + waitingEvents)} waiting for your answer` })).toBeTruthy();
  });

  it("a message that moved no money is not waiting for an answer (CR-011)", () => {
    const base = FIXTURE_SOURCE_EVENTS[0];
    if (base === undefined) throw new Error("fixture has no events");
    const notMoney = { ...base, id: "se-not-money", status: "pending" as const, pendingReason: "notMoney" as const, candidate: null };
    expect(waitingCount([], [notMoney], FIXTURE_NOW_MS)).toBe(0);
  });

  it("sending in the demo shows the demo status inside the panel", async () => {
    open();
    fireEvent.click(screen.getByRole("button", { name: /Open chat/ }));
    const dialog = screen.getByRole("dialog", { name: "Chat" });
    const composer = within(dialog).getByLabelText<HTMLTextAreaElement>("Message MoneyTrace");
    fireEvent.change(composer, { target: { value: "paid 500 for rickshaw" } });
    fireEvent.keyDown(composer, { key: "Enter" });
    expect((await within(dialog).findByRole("alert")).textContent).toBe("Not available yet — demo · nothing was saved");
  });

  it("the panel adds no second main landmark", () => {
    const { container } = open();
    fireEvent.click(screen.getByRole("button", { name: /Open chat/ }));
    expect(container.querySelectorAll("main")).toHaveLength(1);
  });

  it("has no axe violations when open", async () => {
    const { container } = open();
    fireEvent.click(screen.getByRole("button", { name: /Open chat/ }));
    expect((await axe.run(container)).violations).toEqual([]);
  });

  it("shows the question the badge counts, including one whose snooze has passed", () => {
    const later = Date.parse("2026-12-02T00:00:00+06:00");
    render(<ChatLauncher gateway={createFixtureReadModels()} commands={createFixtureCommands()} nowMs={later} />);
    fireEvent.click(screen.getByRole("button", { name: /^Open chat, \d+ waiting for your answer$/ }));
    const dialog = screen.getByRole("dialog", { name: "Chat" });
    expect(within(dialog).getByText(/Home cash counted ৳300 less than expected/)).toBeTruthy();
  });

  it("keeps the chat open when Escape ends a Bangla (IME) composition", () => {
    open();
    fireEvent.click(screen.getByRole("button", { name: /Open chat/ }));
    const dialog = screen.getByRole("dialog", { name: "Chat" });
    fireEvent.keyDown(within(dialog).getByLabelText("Message MoneyTrace"), { key: "Escape", isComposing: true });
    expect(screen.getByRole("dialog", { name: "Chat" })).toBeTruthy();
  });
});

describe("ChatLauncher motion", () => {
  const motionOk = () => {
    window.matchMedia = ((query: string) => ({ matches: false, media: query })) as unknown as typeof window.matchMedia;
  };
  afterEach(() => {
    Reflect.deleteProperty(window, "matchMedia");
    vi.useRealTimers();
  });

  it("slides out before the chat is removed, and is removed even if the animation never ends", () => {
    motionOk();
    vi.useFakeTimers();
    open();
    fireEvent.click(screen.getByRole("button", { name: /Open chat/ }));
    fireEvent.click(screen.getByRole("button", { name: "Close chat" }));
    expect(screen.getByRole("dialog", { name: "Chat" })).toBeTruthy();
    act(() => { vi.advanceTimersByTime(400); });
    expect(screen.queryByRole("dialog", { name: "Chat" })).toBeNull();
  });

  it("is removed as soon as its slide-out ends", () => {
    motionOk();
    open();
    fireEvent.click(screen.getByRole("button", { name: /Open chat/ }));
    fireEvent.click(screen.getByRole("button", { name: "Close chat" }));
    fireEvent.animationEnd(screen.getByRole("dialog", { name: "Chat" }));
    expect(screen.queryByRole("dialog", { name: "Chat" })).toBeNull();
  });

  it("opening again while it slides out keeps it open", () => {
    motionOk();
    vi.useFakeTimers();
    open();
    fireEvent.click(screen.getByRole("button", { name: /Open chat/ }));
    fireEvent.click(screen.getByRole("button", { name: "Close chat" }));
    fireEvent.click(screen.getByRole("button", { name: /Open chat/ }));
    act(() => { vi.advanceTimersByTime(400); });
    expect(screen.getByRole("dialog", { name: "Chat" })).toBeTruthy();
  });
});
