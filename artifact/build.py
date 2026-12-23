#!/usr/bin/env python3
"""Build the Claude artifact version of CarbLens.

Reads ../index.html (the PWA), libre-feed.js, glucose.js, sport.js, insight.js and adapter.js, writes artifact/index.html.
Run after changing either file, then publish artifact/index.html to the artifact.

    python3 artifact/build.py
"""
import pathlib, re

here = pathlib.Path(__file__).resolve().parent
src = (here.parent / 'index.html').read_text()
adapter = (here / 'libre-feed.js').read_text() + (here / 'glucose.js').read_text() + (here / 'sport.js').read_text() + (here / 'insight.js').read_text() + (here / 'adapter.js').read_text()


def replace(s, old, new):
    if old not in s:
        raise SystemExit(f'build: could not find {old[:70]!r} in index.html')
    return s.replace(old, new, 1)


def drop_settings_section(s, title):
    """Remove one <div class="set-sec"> block whose set-ttl is `title`."""
    m = re.search(r'\n    <div class="set-sec">\n      <div class="set-ttl">' + re.escape(title) + r'</div>.*?\n    </div>\n', s, re.S)
    if not m:
        raise SystemExit(f'build: settings section {title!r} not found')
    return s[:m.start()] + '\n' + s[m.end():], m.start()


s = src
s = replace(s, '<title>CarbLens</title>',
            '<title>CarbLens</title>\n<meta name="claude:search" content="A phone-first carb counting and insulin bolus helper. '
            'Describe or photograph a meal, get a carb estimate and suggested dose, log glucose before and after, and review '
            'history and trends. Paper-and-ink food-label look with a bottom tab bar.">')
# 16px inputs so iPhone does not zoom on focus
s = replace(s, 'font-family:var(--sans);font-size:15px;padding:13px 15px', 'font-family:var(--sans);font-size:16px;padding:13px 15px')
# No service worker inside an artifact frame
s = replace(s, "if ('serviceWorker' in navigator) {", "if (false) { // no service worker inside a Claude artifact")
# Settings: Gemini key and the old backup/OAuth panel give way to the artifact panel
s, at = drop_settings_section(s, 'Gemini API Key')
s = s[:at] + '\n    ${cloudSettingsHTML()}' + s[at:]
s, _ = drop_settings_section(s, 'Backup &amp; Export')
# Clearing all history here would fight the cloud copy; single-meal delete stays
s, _ = drop_settings_section(s, 'Data')
# Adapter runs last so it can override functions
i = s.rfind('</body>')
s = s[:i] + '<script>\n' + adapter + '</script>\n' + s[i:]

(here / 'index.html').write_text(s)
print(f'build: wrote artifact/index.html ({len(s) // 1024} KB)')
