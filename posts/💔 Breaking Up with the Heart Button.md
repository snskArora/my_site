#jellyfin #javascript #homelab #plugins #webdev #debugging


Hey all 👋

Jellyfin lets you hold exactly one opinion about a film: a heart. You loved it, or you have no comment. There is no button for "fine, I suppose", and none for "two hours I will never get back".

There is a plugin that swaps the heart for four thumbs and computes recommendations from them, on your own server. I forked it, because I wanted more than it did: my own four levels (Dislike, Okay okay, Like, Super like), rating straight from a poster without opening the film, and a short quiz so a new user doesn't start from nothing.

Most of that lives in the browser, inside a web client I did not write, cannot rebuild, and am only visiting.

Four sidequests, between 22:17 and 00:26 by the commit log. Smallest first, worst last.

---

## 🫥 The Heart With No Name

On a film's own page the plugin already knew where the heart was. Posters were new ground, and my first report on them, exactly as typed:

> when i hover on any title icon (not opening just hover) it shows a heart instead

Jellyfin 12.4 draws its cards in two ways. The older cards are built from strings of HTML, and their heart announces itself:

```html
<button is="emby-ratingbutton" ...>
```

The newer ones are React components, and I could not find one thing on their heart button that says what it is. No id, no name, no telling attribute. The only evidence of its job is the picture inside it:

```javascript
var heartIcon = card.querySelector('.cardOverlayButton-br svg[data-testid="FavoriteIcon"]');
if (heartIcon && heartIcon.closest) {
    return heartIcon.closest('button');
}
```

So that is how the plugin finds the favourite button on those cards: it looks for a drawing of a heart and arrests whoever is holding it. One CSS rule with `:has()` hides the original, and a single button that opens the four levels takes its place.

It works. It will also break the day someone upstream renames an icon, and I know it.

**Scoreboard: 1 of 4.**

---

## 🕳️ Now You See Rows

Next, the home screen. The plugin adds two rows of recommendations there, and next to Jellyfin's own they looked like guests who came to the wedding in tracksuits. They ran from one edge of the window to the other. The posters were small. Hovering brought up none of the usual controls, and there were no arrows to scroll with.

The honest fix was to stop imitating Jellyfin's rows and use the real ones. They are custom elements, `emby-scroller` and `emby-itemscontainer`, each an extension of a plain `div`, and the standard way to create one from a script is:

```javascript
document.createElement('div', { is: 'emby-scroller' });
```

That went out at 22:43. My review:

> the 2 rows are gone completely

Not misaligned, not empty. Gone.

The cause was in Jellyfin's own bundle. The web client carries an old polyfill for custom elements, and the polyfill replaces `document.createElement` with a version of its own. That version expects the second argument to be a string and calls `.toLowerCase()` on it. Hand it the object the standard asks for, and it throws.

So in this one web app, the documented call is the broken one. The way around is to not make the call, and let the HTML parser build the element:

```javascript
function createIs(tag, is, className) {
    var holder = document.createElement('div');
    holder.innerHTML = '<' + tag + ' is="' + is + '"></' + tag + '>';
    var node = holder.children[0];
    holder.removeChild(node);
    ...
}
```

Gluing strings together to make elements is the thing every tutorial tells you not to do. Here it's the only door that opens.

The fix went out at 22:51, eight minutes after the bug, with one addition: if the native row can't be built, the plain one is shown. The next time I'm wrong about someone else's internals, the page gets an ugly row. It doesn't lose one.

**Scoreboard: 2 of 4.**

---

## 🖼️ A Quiz With Nothing to Ask

Recommendations need ratings, and a new user has none. So the plugin got a taste quiz: a dialog that shows a title from your own library, asks what you thought, and moves on. Ten ratings and it has something to work with.

It shipped at 23:14 with a "Take the taste quiz" button. The button's first review:

> take the quiz doesnt work and the console doesnt print any line for it

No dialog, no error, nothing in the console. A silent browser is a dead end, so I asked the thing standing in front of the server. My Jellyfin sits behind a gateway that logs every request, and its log said the browser had done its part: the click reached the plugin, and the plugin answered.

With about 138 bytes. That's a polite shrug in JSON: a status, a few counters, and no cards.

The server had gone through the library looking for titles to ask about, and found none it was willing to show. Two decisions had met, one inherited and one mine:

1. The plugin reads the library with image data switched off. It computes recommendations from metadata and never needed pictures.
2. The quiz only picks titles that have a poster, because a quiz card with a grey rectangle is a sad thing.

Put together: the quiz was checking for posters on a list that had been told not to bring any. Every title failed. It was looking for its glasses in a blindfold.

The fix asks about the poster one candidate at a time, from the title itself. And the browser now says so when there is nothing to ask.

**Scoreboard: 3 of 4.**

---

## 🔁 The Quiz That Wouldn't Take Yes for an Answer

With titles to show, the quiz worked. A little too keenly.

> even after selecting 32 titles ratings i still am seeing the taste quiz on hard refresh

Thirty-two ratings into a quiz that wanted ten, and it still wasn't sure about me.

The rule was one I had picked myself: the quiz is complete when you have rated ten titles *in this run*. A retake starts a new run, and a new run counts from zero. Tidy.

My account's quiz state said this was run 14.

I can guess where most of those came from. "Take the taste quiz" asks the server to restart, and the server opens the new run first and looks for titles second. In the last sidequest it found no titles, every time, and counted the run anyway. So each click on that dead button had started a quiz I never saw, and reset the finish line while it was at it.

The rule became what it should have been from the start. Reach ten ratings once and you are done for good. A retake is something you ask for, never something that happens to you. A title you have rated is never asked again.

One more surfaced at 00:26, from a second account that never got the quiz at all. Signing in as someone else doesn't reload Jellyfin's page, and my script checked once per page load. It had checked me, found me done, and considered the matter closed for everyone in the house.

**Scoreboard: 4 of 4.**

---

## 🧠 What This Taught Me

- **In someone else's client, the bundle is the documentation.** The standard says how `createElement` works. The bundle says how it works here.
- **Sometimes the only handle on a thing is what it looks like.** A selector that finds a button by its icon is a debt.
- **Two reasonable decisions can cancel out.** "Skip the images" and "require a poster" were each fine until they met.
- **A button that does nothing can still be doing something.** Mine was starting quiz runs on the server.
- **Fall back, don't fall over.** An ugly row is a better failure than a missing one.

## 🚀 What's Next

Every one of these fixes leans on how Jellyfin 12.4 happens to build its pages, so each upgrade is now a small exam. Two places have not been checked at all: the legacy layout, and the Android app, where nothing can be hovered. After those come the rows I wanted in the first place, starting with "Because you liked X".

## 💬 Final Thoughts

I set out to move one button, and spent the evening learning how a stranger's house is wired by tripping its breakers one at a time. The heart is still in there, for the record. Jellyfin draws it on every card, faithfully, and one line of my stylesheet makes sure nobody sees it.
