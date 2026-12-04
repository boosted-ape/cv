import { For, Show, createEffect, createSignal, onCleanup, onMount } from "solid-js";

export type TerminalPost = {
  slug: string;
  title: string;
  href: string;
  date: string;
  summary: string;
  tags: string[];
};
export type TerminalLink = { label: string; href: string };
export type TerminalProps = {
  posts: TerminalPost[];
  links: TerminalLink[];
  handle: string;
  host: string;
  bio: string;
};

type LineKind = "input" | "out" | "muted" | "error";
type Line = { id: number; kind: LineKind; text: string; href?: string };
type CommandContext = {
  print: (kind: LineKind, text: string, href?: string) => void;
  clear: () => void;
};
type Command = { summary: string; run: (args: string[], ctx: CommandContext) => void };

const CHAR_MS = 14;
const LINE_MS = 260;
const HINT = "type help for commands, tab to complete";

export default function Terminal(props: TerminalProps) {
  let nextId = 0;
  let bootTimer = 0;
  let focusFrame = 0;
  let scrollFrame = 0;
  let bootCancelled = false;
  let inputRef: HTMLInputElement | undefined;
  let bodyRef: HTMLDivElement | undefined;
  let rootRef: HTMLDivElement | undefined;
  let history: string[] = [];
  let historyPos = 0;
  let draft = "";

  const [lines, setLines] = createSignal<Line[]>([]);
  const [bootDone, setBootDone] = createSignal(false);
  const [focused, setFocused] = createSignal(false);
  const [input, setInput] = createSignal("");

  const addLine = (kind: LineKind, text: string, href?: string) => {
    const line = { id: nextId++, kind, text, href };
    setLines((previous) => [...previous, line]);
    return line.id;
  };
  const updateLine = (id: number, text: string) =>
    setLines((previous) => previous.map((line) => (line.id === id ? { ...line, text } : line)));

  const bootSteps = [
    { command: "whoami", output: props.handle },
    { command: "cat /etc/motd", output: props.bio },
    { command: "ls", output: "posts/  about.txt  links.txt" },
  ];

  const finishBoot = () => {
    if (bootDone()) return;
    bootCancelled = true;
    clearTimeout(bootTimer);
    bootTimer = 0;
    const finalLines = bootSteps.flatMap((step): Line[] => [
      { id: nextId++, kind: "input", text: step.command },
      { id: nextId++, kind: "out", text: step.output },
    ]);
    setLines(finalLines);
    setBootDone(true);
    window.cancelAnimationFrame(scrollFrame);
    scrollFrame = window.requestAnimationFrame(() => {
      if (bodyRef) bodyRef.scrollTop = bodyRef.scrollHeight;
    });
  };

  const schedule = (callback: () => void, delay: number) => {
    bootTimer = window.setTimeout(() => {
      bootTimer = 0;
      callback();
    }, delay);
  };

  const typeBootStep = (index: number) => {
    if (bootCancelled) return;
    if (index >= bootSteps.length) return finishBoot();
    const step = bootSteps[index];
    const id = addLine("input", "");
    let charIndex = 0;
    const typeNext = () => {
      if (bootCancelled) return;
      charIndex += 1;
      updateLine(id, step.command.slice(0, charIndex));
      if (charIndex < step.command.length) return schedule(typeNext, CHAR_MS);
      schedule(() => {
        if (bootCancelled) return;
        addLine("out", step.output);
        schedule(() => typeBootStep(index + 1), LINE_MS);
      }, LINE_MS);
    };
    schedule(typeNext, CHAR_MS);
  };

  onMount(() => {
    const reduced =
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (reduced) finishBoot();
    else typeBootStep(0);
  });

  onCleanup(() => {
    bootCancelled = true;
    clearTimeout(bootTimer);
    if (typeof window !== "undefined") {
      window.cancelAnimationFrame(focusFrame);
      window.cancelAnimationFrame(scrollFrame);
    }
  });

  createEffect(() => {
    lines();
    bootDone();
    if (bodyRef) bodyRef.scrollTop = bodyRef.scrollHeight;
  });

  const keepInputVisible = () => {
    if (!bodyRef || !inputRef) return;
    const body = bodyRef.getBoundingClientRect();
    const field = inputRef.getBoundingClientRect();
    if (field.bottom > body.bottom) bodyRef.scrollTop += field.bottom - body.bottom;
    else if (field.top < body.top) bodyRef.scrollTop -= body.top - field.top;
  };

  const readTheme = () => {
    const root = document.documentElement;
    if (root.classList.contains("dark")) return "dark";
    if (root.classList.contains("light")) return "light";
    return root.dataset.theme ?? "light";
  };

  const context: CommandContext = {
    print: (kind, text, href) => addLine(kind, text, href),
    clear: () => setLines([]),
  };

  const registry: Record<string, Command> = {
    cat: {
      summary: "print a file or post",
      run: (args, ctx) => {
        const name = args[0];
        if (!name) return ctx.print("error", "usage: cat <name>");
        if (name === "about.txt") return ctx.print("out", props.bio);
        if (name === "links.txt") {
          if (props.links.length === 0) return ctx.print("muted", "(empty)");
          return props.links.forEach((link) => ctx.print("out", `${link.label}  ${link.href}`, link.href));
        }
        const slug = name.endsWith(".md") ? name.slice(0, -3) : name;
        const post = props.posts.find((candidate) => candidate.slug === slug);
        if (!post) {
          ctx.print("error", `cat: ${name}: no such file or directory`);
          return ctx.print("muted", "run ls to see available files");
        }
        ctx.print("out", post.title);
        const meta = [post.date, post.tags.join(" ")].filter(Boolean).join("  ");
        if (meta) ctx.print("muted", meta);
        ctx.print("out", post.summary);
        ctx.print("out", post.href, post.href);
      },
    },
    clear: { summary: "clear the screen", run: (_args, ctx) => ctx.clear() },
    date: {
      summary: "print the current date",
      run: (_args, ctx) => ctx.print("out", new Date().toISOString().slice(0, 10)),
    },
    echo: { summary: "print text", run: (args, ctx) => ctx.print("out", args.join(" ")) },
    help: {
      summary: "list available commands",
      run: (_args, ctx) => {
        const names = Object.keys(registry).sort();
        const width = Math.max(...names.map((name) => name.length));
        names.forEach((name) => ctx.print("out", `${name.padEnd(width)}  ${registry[name].summary}`));
      },
    },
    ls: { summary: "list files", run: (_args, ctx) => ctx.print("out", "posts/  about.txt  links.txt") },
    open: {
      summary: "open a post by number",
      run: (args, ctx) => {
        const index = Number(args[0]);
        const post = args[0] && Number.isInteger(index) ? props.posts[index - 1] : undefined;
        if (!post) {
          ctx.print("error", "usage: open <n>");
          if (props.posts.length > 0) ctx.print("muted", `available: 1-${props.posts.length}`);
          return;
        }
        window.location.assign(post.href);
      },
    },
    posts: {
      summary: "list posts",
      run: (_args, ctx) => {
        if (props.posts.length === 0) return ctx.print("muted", "no posts yet");
        const numberWidth = String(props.posts.length).length;
        const titleWidth = Math.max(...props.posts.map((post) => post.title.length));
        props.posts.forEach((post, index) => {
          const number = String(index + 1).padStart(numberWidth);
          ctx.print("out", `${number}. ${post.title.padEnd(titleWidth)}  ${post.date}`, post.href);
        });
      },
    },
    sudo: {
      summary: "run a command as root",
      run: (_args, ctx) => ctx.print("error", "sudo: a password is required"),
    },
    theme: {
      summary: "toggle the color theme",
      run: (_args, ctx) => {
        const themeWindow = window as unknown as { toggleTheme?: () => string | void };
        if (typeof themeWindow.toggleTheme !== "function") {
          return ctx.print("muted", "theme toggle unavailable");
        }
        const before = readTheme();
        const result = themeWindow.toggleTheme();
        const next = typeof result === "string" ? result : readTheme();
        ctx.print("out", `theme: ${next === before ? (before === "dark" ? "light" : "dark") : next}`);
      },
    },
    whoami: { summary: "print the current user", run: (_args, ctx) => ctx.print("out", props.handle) },
  };

  const commonPrefix = (matches: string[], prefix: string) => {
    let common = matches[0] ?? "";
    for (const match of matches.slice(1)) {
      while (!match.startsWith(common)) common = common.slice(0, -1);
    }
    return common.length > prefix.length ? common : undefined;
  };

  const complete = () => {
    const value = input();
    if (value === "cat") return setInput("cat ");
    if (value.startsWith("cat ")) {
      const prefix = value.slice(4);
      const targets = [
        "about.txt",
        "links.txt",
        ...props.posts.flatMap((post) => [`${post.slug}.md`, post.slug]),
      ];
      const matches = targets.filter((target) => target.startsWith(prefix));
      const next = commonPrefix(matches, prefix);
      if (next !== undefined) setInput(`cat ${next}${matches.length === 1 ? " " : ""}`);
      return;
    }
    const matches = Object.keys(registry).sort().filter((name) => name.startsWith(value));
    const next = commonPrefix(matches, value);
    if (next !== undefined) setInput(`${next}${matches.length === 1 ? " " : ""}`);
  };

  const run = (raw: string) => {
    const trimmed = raw.trim();
    if (!trimmed) return;
    addLine("input", raw);
    const [name, ...args] = trimmed.split(/\s+/);
    const command = name ? registry[name] : undefined;
    if (!command || typeof command.run !== "function") {
      addLine("error", `command not found: ${name}`);
      addLine("muted", "type help");
      return;
    }
    command.run(args, context);
  };

  const submit = (event: SubmitEvent) => {
    event.preventDefault();
    const value = input();
    if (!value.trim()) return;
    history.push(value.trim());
    historyPos = history.length;
    draft = "";
    setInput("");
    run(value);
    inputRef?.focus({ preventScroll: true });
    keepInputVisible();
  };

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === "ArrowUp") {
      event.preventDefault();
      if (history.length === 0) return;
      if (historyPos === history.length) draft = input();
      historyPos = Math.max(0, historyPos - 1);
      setInput(history[historyPos]);
    } else if (event.key === "ArrowDown") {
      event.preventDefault();
      if (historyPos === history.length) return;
      historyPos = Math.min(history.length, historyPos + 1);
      setInput(historyPos === history.length ? draft : history[historyPos]);
    } else if (event.key === "Tab" && !event.shiftKey) {
      event.preventDefault();
      complete();
    } else if (event.key === "Escape") {
      inputRef?.blur();
    } else if (event.ctrlKey && event.key.toLowerCase() === "l") {
      event.preventDefault();
      setLines([]);
    }
  };

  const onRootClick = (event: MouseEvent) => {
    if ((event.target as HTMLElement | null)?.closest("a")) return;
    if (!bootDone()) {
      finishBoot();
      window.cancelAnimationFrame(focusFrame);
      focusFrame = window.requestAnimationFrame(() => {
        inputRef?.focus({ preventScroll: true });
        keepInputVisible();
      });
      return;
    }
    inputRef?.focus({ preventScroll: true });
    keepInputVisible();
  };

  return (
    <div ref={rootRef} class="terminal" classList={{ "is-focused": focused() }} role="region" aria-label="Interactive terminal" onClick={onRootClick}>
      <div class="terminal-bar">
        <span class="terminal-dots" aria-hidden="true"><i /><i /><i /></span>
        <span class="terminal-title">{`visitor@${props.host}: ~`}</span>
        <span class="terminal-status">online</span>
      </div>

      <div class="terminal-body" ref={bodyRef}>
        <For each={lines()}>
          {(line) => (
            <div class={`term-line term-line--${line.kind}`}>
              <Show when={line.kind === "input"}>
                <span class="term-prompt">
                  <span class="term-prompt-user">{`visitor@${props.host}`}</span>
                  <span class="term-prompt-path">~</span>
                  <span class="term-prompt-sigil">$</span>
                </span>
              </Show>
              <Show when={line.href} fallback={<span>{line.text}</span>}>
                <a class="term-link" href={line.href}>{line.text}</a>
              </Show>
            </div>
          )}
        </For>

        <noscript>
          <div class="term-line term-line--muted">
            JavaScript is off. The terminal needs it; the rest of the page does not.
          </div>
        </noscript>

        <Show when={bootDone()}>
          <form class="term-form" onSubmit={submit}>
            <label class="term-prompt" for="term-input">
              <span class="term-prompt-user">{`visitor@${props.host}`}</span>
              <span class="term-prompt-path">~</span>
              <span class="term-prompt-sigil">$</span>
            </label>
            <input
              ref={inputRef} id="term-input" class="term-input" value={input()}
              onInput={(event) => setInput(event.currentTarget.value)} onKeyDown={onKeyDown}
              onFocus={() => setFocused(true)} onBlur={() => setFocused(false)}
              aria-label="Terminal command" autocomplete="off" autocapitalize="off" spellcheck={false}
            />
          </form>
          <div class="term-hint">{HINT}</div>
        </Show>
      </div>
    </div>
  );
}
