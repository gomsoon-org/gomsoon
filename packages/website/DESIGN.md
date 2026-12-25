---
name: Gomsoon
description: A paper-cut forest under a bear moon, from night to morning.
colors:
  moon: "#ffd58a"
  bear: "#e9b14f"
  amber: "#ffc773"
  plum: "#5a2d6e"
  berry: "#8a3558"
  ember: "#9c3d2c"
  night: "#0a0d29"
  sky: "#10163f"
  indigo: "#1c2560"
  dusk-violet: "#4a3a86"
  ridge-night-far: "#39307a"
  ridge-night-middle: "#262a68"
  ridge-night-near: "#171c4b"
  ridge-dawn-far: "#f7a05f"
  ridge-dawn-middle: "#d9744d"
  ridge-dawn-near: "#8f4350"
  forest-floor: "#3b1c45"
  sand: "#fff3da"
  pale: "#f5f1ff"
  ink: "#241236"
  ink-hover: "#45285f"
  rule: "#24123640"
  phone-frame: "#150a22"
  white: "#ffffff"
typography:
  display:
    fontFamily: "Bricolage Grotesque, ui-sans-serif, sans-serif"
    fontSize: "clamp(3rem, 7vw, 6rem)"
    fontWeight: 700
    lineHeight: 1.02
    letterSpacing: "-0.03em"
  page-title:
    fontFamily: "Bricolage Grotesque, ui-sans-serif, sans-serif"
    fontSize: "clamp(2.6rem, 6vw, 4.8rem)"
    fontWeight: 700
    lineHeight: 1.02
    letterSpacing: "-0.03em"
  headline:
    fontFamily: "Bricolage Grotesque, ui-sans-serif, sans-serif"
    fontSize: "clamp(2.1rem, 4.8vw, 4rem)"
    fontWeight: 700
    lineHeight: 1.02
    letterSpacing: "-0.03em"
  title:
    fontFamily: "Bricolage Grotesque, ui-sans-serif, sans-serif"
    fontSize: "1.4rem"
    fontWeight: 700
    lineHeight: 1.2
    letterSpacing: "-0.02em"
  lede:
    fontFamily: "Bricolage Grotesque, ui-sans-serif, sans-serif"
    fontSize: "1.25rem"
    fontWeight: 450
    lineHeight: 1.55
  body:
    fontFamily: "Bricolage Grotesque, ui-sans-serif, sans-serif"
    fontSize: "1.125rem"
    fontWeight: 450
    lineHeight: 1.55
  label:
    fontFamily: "Bricolage Grotesque, ui-sans-serif, sans-serif"
    fontSize: "1.125rem"
    fontWeight: 600
    lineHeight: 1.55
rounded:
  screen: "14px"
  phone: "34px"
  pill: "99px"
spacing:
  gutter: "1.25rem"
  row: "0.8rem"
  column-gap: "4rem"
  section: "clamp(3rem, 6vw, 5rem)"
  page-end: "6rem"
components:
  button-moon:
    backgroundColor: "{colors.moon}"
    textColor: "{colors.ink}"
    rounded: "{rounded.pill}"
    padding: "0.9rem 1.5rem"
  button-moon-hover:
    backgroundColor: "{colors.white}"
    textColor: "{colors.ink}"
  button-moon-active:
    backgroundColor: "{colors.bear}"
    textColor: "{colors.ink}"
  button-ink:
    backgroundColor: "{colors.ink}"
    textColor: "{colors.moon}"
    rounded: "{rounded.pill}"
    padding: "0.9rem 1.5rem"
  button-ink-hover:
    backgroundColor: "{colors.ink-hover}"
    textColor: "{colors.moon}"
  menu-panel:
    backgroundColor: "{colors.pale}"
    textColor: "{colors.ink}"
    rounded: "{rounded.screen}"
    padding: "0.6rem 1.2rem"
  phone-screen:
    backgroundColor: "{colors.phone-frame}"
    rounded: "{rounded.phone}"
    width: "min(310px, 78vw)"
  footer:
    backgroundColor: "{colors.forest-floor}"
    textColor: "{colors.pale}"
    padding: "2.5rem 0 3rem"
---

# Design System: Gomsoon

## Overview

**Creative North Star: "The Forest Night Watch"**

The site is a forest made of flat cut paper. A full moon with the Gomsoon bear in it hangs behind four ridges of pine trees, and the sky moves from night toward morning. The scene carries the brand, so the interface on top of it stays plain: large type, one pill button, thin rules and real screens of the app.

Every page opens in the forest at night and lands on warm sand, where the reading happens. The homepage stretches that change across its full length, through indigo, plum, berry, ember and amber. The other pages make it in one step, with a short night band and a hill in the color of the page below.

Motion belongs to the landscape. Ridges drift at different speeds and the moon and sun travel with the scroll. All of it stops when the visitor asks for reduced motion.

**Key Characteristics:**
- Flat ridges and trees, drawn from one shared set of shapes.
- Night at the top of every page, sand under long text.
- One typeface, bold and tight in headings.
- Moon-yellow pills on the night, ink pills on the morning.
- Real app screens as the only pictures besides the scene.

## Colors

A cold night sky warms through sunset tones to a pale morning, with moon yellow as the constant light.

### Primary
- **Moon Yellow** (`moon`): The moon, the logo and the main button on dark sky. It is also the text color inside ink buttons and the text selection color.
- **Bear Gold** (`bear`): The bear drawn on the moon, and the pressed main button.

### Secondary
- **Morning Amber** (`amber`): The full background of a daytime section.
- **Dusk Plum, Berry and Ember** (`plum`, `berry`, `ember`): Steps in a long sky gradient. They are sky, never button or text colors.

### Tertiary
- **Night Ridges** (`ridge-night-far`, `ridge-night-middle`, `ridge-night-near`, then `night`): The four hills from far to near. Nearer hills are darker.
- **Dawn Ridges** (`ridge-dawn-far`, `ridge-dawn-middle`, `ridge-dawn-near`, then `forest-floor`): The same four hills in morning light.

### Neutral
- **Deep Night** (`night`): The nearest night ridge and the ground below it.
- **Evening Sky, Indigo and Dusk Violet** (`sky`, `indigo`, `dusk-violet`): The top, middle and bottom of the night band.
- **Warm Sand** (`sand`): The page background under long text.
- **Pale Lilac** (`pale`): Text on night colors, and the menu panel.
- **Night Ink** (`ink`): Text on sand and amber, and the button on light ground. `ink-hover` is its hover color.
- **Thin Ink** (`rule`): Dividers on sand and amber. It is ink at 25 percent opacity.
- **Forest Floor** (`forest-floor`): The footer and the nearest dawn ridge, so the last hill runs into the footer.
- **Phone Frame** (`phone-frame`): The border around portrait app screens.

### Named Rules
**The Light Follows the Ground Rule.** Night colors take pale text and the moon button. Sand and amber take ink text and the ink button.

**The Sky Order Rule.** A long sky gradient moves in one direction: night, indigo, plum, berry, ember, then amber and sand.

## Typography

**Display Font:** Bricolage Grotesque (with ui-sans-serif, sans-serif)
**Body Font:** Bricolage Grotesque (with ui-sans-serif, sans-serif)

**Character:** One variable typeface does everything. It is bold and tightly set in headings, and slightly heavier than regular in text, which keeps pale letters firm on dark sky.

### Hierarchy
- **Display** (700, `display`): The homepage headline only.
- **Page Title** (700, `page-title`): The title in the night band of every other page. It wraps within 16 characters.
- **Headline** (700, `headline`): Full-width section headings. A heading in a narrow column steps down: up to 3rem beside a screen, and 1.6rem for a question in a list.
- **Title** (700, `title`): Item names inside a section.
- **Lede** (450, `lede`): The paragraph under a page title. Keep it within 40 to 52 characters per line.
- **Body** (450, `body`): Everything else. Long text stays within 58 to 66 characters per line, and text beside a screen within 42.
- **Label** (600, `label`): The header links and the links that jump within a page. Buttons use 700.

### Named Rules
**The One Voice Rule.** Hierarchy comes from size and weight in Bricolage Grotesque. There is no second typeface.

**The Balanced Heading Rule.** Headings balance their lines, and paragraphs, list items and definitions avoid short last lines.

## Layout

Content sits in one centered column, at most 1200px wide, with a 1.25rem gutter on each side. The scene always runs the full width of the window.

A section that pairs text with an app screen uses two columns with a 4rem gap, and the screen gets the larger share (about 1 to 1.4). Long lists on inner pages use a narrow column for the name or date and a wide one for the text. Sections have generous space that grows with the window, while rows inside a list stay close and are divided by thin rules.

At 820px and below, every pair becomes one column with the text first. The header keeps the logo and Download, and moves the other links into a menu. Landscape app screens switch to the phone version where one exists. Two phone screens side by side become a row that scrolls sideways and snaps. At 360px and below, the header shows the bear without the name.

### Named Rules
**The Hill Between Rule.** Where the ground changes from sky to a flat color, or from amber to sand, a hill in the next color forms the edge. Between two sections on the same ground, use space or a thin rule.

## Elevation & Depth

The scene is flat. Its depth comes from overlap and color: four ridges, one behind another, with the moon behind them all. Pills, menus and lists have no shadow. Only app screens cast one, so they read as real objects in front of the paper.

### Shadow Vocabulary
- **Screen at night** (`box-shadow: 0 24px 60px -20px #0009`): App screens on dark sky.
- **Screen by day** (`box-shadow: 0 24px 50px -24px #24123699`): App screens on sand, tinted with ink.
- **Main screen** (`box-shadow: 0 30px 80px -20px #000`): The large screen that rises from the treeline on the homepage.

### Named Rules
**The Only Screens Cast Shadows Rule.** A soft shadow marks a real app screen. Nothing else has one.

## Shapes

The scene is built from three shapes: a circle for the moon and sun, rolling hills, and stepped pine trees. One seeded generator draws all four ridges, so every page shows the same forest. Fills are solid, with no outlines.

Interface shapes are rounder than the trees. Buttons are full pills (99px). Landscape app screens and the menu panel have gentle corners (14px). Portrait screens have a phone's corners (34px) inside an 8px dark frame. Lists and sections have no box, only a rule on top: 1px on sand and 2px on amber.

## Components

### Buttons
Large, simple pills that name the action and the platform.
- **Shape:** Full pill (99px), with 0.9rem by 1.5rem padding and 700 weight.
- **Moon:** Moon yellow with ink text, for dark sky.
- **Ink:** Ink with moon-yellow text, for sand, amber and the dawn sky.
- **Hover:** The moon pill turns white and the ink pill turns a lighter purple, over 0.2s. When pressed, the moon pill turns bear gold and the ink pill turns lighter still. Buttons do not move.
- **Focus:** A 3px ring in the color of the pill, 4px away from it, because the text color would vanish against the page.

### Links
Links keep the color of the text around them and always show an underline in running text. The underline gets thicker on hover. Secondary actions beside a button are plain underlined links.

### Navigation
- **Header:** It lies over the night sky with no bar behind it, and does not follow the scroll. The bear mark is moon yellow, and the name and links are pale.
- **Links:** Weight 600 with no underline at rest. Hover and the current page show an underline.
- **Small windows:** The menu opens a pale lilac panel with ink text, aligned to the right edge.
- **Footer:** Forest floor with pale text: one sentence on the left and a wrapping row of links on the right.

### Spec List
Name and value rows with a rule on top of each. The name is bold and takes the narrow column. In small windows the value moves under the name.

### App Screens
Real screens of the app with a sample project. Landscape screens have no frame. Portrait screens sit in the dark phone frame, at most 310px wide. Each one has a text description of what it shows.

### Night Band
The top of every inner page: evening sky, the two nearest ridges, a page title, a lede, and a hill in the color of what follows.

### Bear Moon
The bear in gold on a moon-yellow circle, filling 68 percent of its width, partly hidden by the far ridge. On the homepage it sets behind the ridges on the first scroll, and the bear returns in a paler sun that rises at the end. The ridges drift by up to 110px, the far one most and the nearest not at all. This movement follows the scroll position and has no timing of its own. With reduced motion, or where scroll animation is not supported, the scene stands still and complete.

## Do's and Don'ts

### Do:
- **Do** open every page in the forest at night, and put long text on sand.
- **Do** match the button to the ground: moon yellow on night, ink on sand and amber.
- **Do** reuse the shared ridges, the hill edge and the bear mark for new scenes.
- **Do** make nearer ridges darker than the ones behind them.
- **Do** let a new scene stand still and complete under reduced motion.
- **Do** keep stars away from text, and hide them in small windows.

### Don't:
- **Don't** add outlines, textures or shadows to the paper scene.
- **Don't** put lists or features in cards. Use columns and thin rules.
- **Don't** add a second typeface.
- **Don't** use plum, berry or ember for buttons or text.
- **Don't** move or scale buttons and app screens on hover.
- **Don't** draw imitation app screens. Show the real app.
