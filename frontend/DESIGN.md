---
name: FluxGate dashboard
description: An operator's view of traffic passing a gate
colors:
  canvas: "oklch(0.982 0.002 250)"
  surface: "oklch(1 0 0)"
  sunken: "oklch(0.965 0.003 250)"
  line: "oklch(0.915 0.004 250)"
  line-strong: "oklch(0.83 0.006 250)"
  ink: "oklch(0.21 0.012 255)"
  ink-2: "oklch(0.42 0.012 255)"
  ink-3: "oklch(0.5 0.012 255)"
  primary: "oklch(0.25 0.012 255)"
  primary-hover: "oklch(0.34 0.012 255)"
  primary-fg: "oklch(0.99 0 0)"
  accent: "oklch(0.5 0.17 256)"
  ok: "oklch(0.45 0.12 152)"
  warn: "oklch(0.47 0.1 70)"
  bad: "oklch(0.5 0.19 27)"
  flow-passed: "#2a78d6"
  flow-limited: "#c98500"
  flow-failed: "#d03b3b"
typography:
  statement:
    fontFamily: "Geist, ui-sans-serif, system-ui, sans-serif"
    fontSize: "1.5rem"
    fontWeight: 600
    lineHeight: "2rem"
    letterSpacing: "-0.025em"
  headline:
    fontFamily: "Geist, ui-sans-serif, system-ui, sans-serif"
    fontSize: "1.25rem"
    fontWeight: 600
    lineHeight: "1.75rem"
    letterSpacing: "-0.025em"
  title:
    fontFamily: "Geist, ui-sans-serif, system-ui, sans-serif"
    fontSize: "0.8125rem"
    fontWeight: 600
    lineHeight: "1.25rem"
  body:
    fontFamily: "Geist, ui-sans-serif, system-ui, sans-serif"
    fontSize: "0.8125rem"
    fontWeight: 400
    lineHeight: "1.25rem"
  label:
    fontFamily: "Geist, ui-sans-serif, system-ui, sans-serif"
    fontSize: "0.75rem"
    fontWeight: 500
    lineHeight: "1.125rem"
  data:
    fontFamily: "Geist Mono, ui-monospace, monospace"
    fontSize: "0.75rem"
    fontWeight: 400
    lineHeight: "1.125rem"
  axis:
    fontFamily: "Geist, ui-sans-serif, system-ui, sans-serif"
    fontSize: "0.6875rem"
    fontWeight: 400
    lineHeight: "1rem"
rounded:
  sm: "4px"
  md: "6px"
  lg: "8px"
  xl: "10px"
components:
  button-primary:
    backgroundColor: "{colors.primary}"
    textColor: "{colors.primary-fg}"
    rounded: "{rounded.md}"
    height: "32px"
    padding: "0 12px"
  button-primary-hover:
    backgroundColor: "{colors.primary-hover}"
  button-secondary:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.ink}"
    rounded: "{rounded.md}"
    height: "32px"
    padding: "0 12px"
  input:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.ink}"
    rounded: "{rounded.md}"
    height: "32px"
    padding: "0 10px"
  panel:
    backgroundColor: "{colors.surface}"
    rounded: "{rounded.lg}"
    padding: "16px"
  nav-item:
    textColor: "{colors.ink-2}"
    rounded: "{rounded.md}"
    height: "32px"
    padding: "0 8px"
---

# Design System: FluxGate dashboard

The values above are the light theme. `app/globals.css` is the source for both themes and wins wherever the two differ. The descriptive language here was not confirmed in an interview. It records what the code already did, plus the direction set in Phase 4 of the plan: evolve, do not replace.

## Overview

**Creative North Star: "The Gate"**

The mark is two ink posts with a blue line of traffic running between them, and the dashboard is that drawing with real numbers in it. Ink is the structure: posts, text, buttons. Blue is what flows. Everything else is quiet, cool grey, so that when something is turned away or breaks, amber and red are the only loud things on screen.

It is a tool people open while worried. It uses standard controls in standard places, at a density that shows a page of rows without scrolling, and it spends its one expressive move on the thing the product is about.

**Key Characteristics:**
- Ink for actions, blue for traffic, selection and links, amber and red only for trouble
- One signature: the flow
- One typeface, on a tight fixed scale
- Flat surfaces, separated by lines and tone
- Sentences that say what is known, with the link that proves them

## Colors

Cool near-neutrals carry the interface, and colour always means something.

### Primary
- **Gate Ink** (primary): primary buttons, the mark's posts, incident posts in the flow, and the bars that show how far an incident is from usual. Inverts to near-white in the dark theme.

### Secondary
- **Signal Blue** (accent): selection, focus rings and links in text.
- **Flow Blue** (flow-passed): traffic that passed. Also the line in the mark.

### Tertiary
- **Turned-away Amber** (flow-limited) and **Broken Red** (flow-failed): the other two outcomes, in charts only.
- **ok**, **warn** and **bad**: the same meanings for text and badges, stepped to be readable as text, each with a soft background.

### Neutral
- **Canvas**, **Surface**, **Sunken**: the page, the panels on it, and the navigation and table headers.
- **Ink**, **Ink 2**, **Ink 3**: text, secondary text, and labels. Ink 3 is the lightest text allowed, and passes 4.5:1 on every surface.

### Named Rules
**The Three Outcomes Rule.** Passed is blue, limited is amber, failed is red, on every page and in that order. No other series may use these colours for something else.

**The Validated Rule.** The three flow colours touch each other, so they are checked together for colour-blind separation and for 3:1 contrast against the panel in both themes. Changing one means checking all three again.

## Typography

**Body Font:** Geist, for everything
**Mono Font:** Geist Mono, only for things that are code: path prefixes, IDs, URLs, commands, key hints

**Character:** One plain, technical sans, with hierarchy from weight and a few fixed sizes.

### Hierarchy
- **Display** (600, `text-3xl`, and `text-5xl` from 640 px): the landing page's headline only. Its section titles are `text-2xl`, and `text-3xl` from 640 px.
- **Statement** (600, 1.5rem): the one sentence that leads the overview. Once per page at most.
- **Headline** (600, 1.25rem): page titles.
- **Title** (600, 0.8125rem): panel titles.
- **Body** (400, 0.8125rem to 0.875rem): text and table cells. Prose stays under 70 characters a line.
- **Label** (500, 0.75rem): table headers, captions, badges.

### Named Rules
**The Column Rule.** Tabular figures wherever numbers line up vertically. A number standing alone uses normal figures.

## Layout

A 240 px navigation rail on the left from 1024 px, and a drawer below that. Content is one column up to 1200 px wide, with 12 px between panels and 16 px inside them. Tables drop columns as the screen narrows and never drop the status. Filters sit in one row above everything they apply to.

On phones, and on anything operated by touch, every control is at least 44 px tall and wide. Density is for a mouse.

## Elevation & Depth

Flat. Depth comes from tone and one-pixel lines: canvas, then surface, with sunken for navigation and headers. The single shadow belongs to things that float over the page.

### Shadow Vocabulary
- **Pop** (`0 1px 2px` plus `0 12px 32px -8px`, both low opacity ink): dialogs, the command palette, the detail drawer. Nothing at rest has a shadow.

## Shapes

Small radii that grow with the element: 4 px for badges and segments, 6 px for controls, 8 px for panels, 10 px for dialogs. Lines in the flow and in the mark have round caps. No side stripes, no nested cards.

## Components

### Buttons
Ink for the one primary action, outlined for the rest, and red only for the confirmation of something destructive. The label stays in place while loading, so a button never changes width. 32 px tall, or 44 px on phones.

### Panels
A surface with a one-pixel line around it and a title row. Tables run to the panel's edges.

### Inputs
Outlined, with the label above and the hint or error below. The error replaces the hint and is tied to the field.

### Navigation
Grouped links with an icon and a label. The current page has a tinted background and medium weight. A count beside Anomalies appears only while an incident is active.

### The flow (signature)
`components/flow.tsx`. Traffic over time as the mark draws it:

- **Above the baseline**, a blue line with a faint wash: requests that passed.
- **Below the baseline**, bars that hang: failed in red against the baseline, limited in amber beneath it. A healthy period has nothing below the line, which can be seen without reading anything.
- **Ink posts** standing on the line, with a gap around them, as in the mark: times when an incident started.
- **Dotted ends**: the first and last points cover less time than the others, so a solid line would look like traffic falling away.
- **One scale**, above and below. A count above zero is always drawn at least 3 px tall, so one failure among ten thousand requests can be seen. The figures beside it are exact.
- **The legend is the readout.** It shows totals until a time is chosen with the pointer, a tap or the arrow keys, and then that time's own figures. Each figure links to the requests behind it. There is no floating tooltip to cover the data or run off a phone.

`FlowBar` is the same three outcomes as one thin bar, for a table row. Both take plain numbers and know nothing about where they came from, so that incidents and the landing page can use them.

### The health statement
`app/(app)/overview/health-statement.tsx`, with its rules in `lib/health.ts`. One sentence about the last 15 minutes, whatever range the charts show, with the evidence under it and a link to the failing requests. It has four tones, and "unknown" is one of them: no traffic, fewer than 20 requests, or figures that did not load. The thresholds are written on the page. While an incident is active the sentence is about that instead, and names up to three, each with a link to its own page.

### Status in rows
A request's status is plain text on grey unless it failed or was limited. Most rows are fine, so colour on them would hide the ones that are not.

### Motion
Between 150 and 250 ms, and only when something changes state: a dialog or detail panel arriving, a step being completed, a control changing colour. Charts do not animate when they refresh, because motion would suggest a change that did not happen. With reduced motion, nothing moves: arrivals fade in place, spinners pulse, and colour changes stay.

## Do's and Don'ts

### Do:
- **Do** lead with what is known, in a sentence, before any chart.
- **Do** say how many requests a judgement is based on.
- **Do** give every chart a table with the same numbers.
- **Do** keep the previous data on screen, dimmed, while new data loads.
- **Do** pair every status colour with an icon or a word.

### Don't:
- **Don't** show five equal tiles. One thing leads, and the rest support it.
- **Don't** call a workspace healthy when it has little or no traffic, or when the data did not load.
- **Don't** put two scales on one chart.
- **Don't** use the flow as decoration. If there are no numbers behind it, use the mark.
- **Don't** add eyebrow labels above headings, gradients, glass or coloured side stripes.
