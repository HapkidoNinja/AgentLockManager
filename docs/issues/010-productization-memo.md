---
title: "Productization memo"
labels: [type:docs]
milestone: "M1: Week-1 MVP"
---
A short memo: who would pay, what a hosted Cloudflare product would look like, and how it builds on the developer platform.

Cover the target users (teams running several coding agents), pricing hooks (per workspace, per agent, per lease-hour), the competitive landscape (docs/prior-art.md), the platform pieces used (Workers, Durable Objects, SQLite storage, alarms, Agents SDK, Access) and what is still missing.

Include the licensing model: FSL-1.1-ALv2 lets teams self-host freely, reserves hosted commercial offerings to the licensor, and converts each release to Apache 2.0 after two years. Explain how this fits a hosted product and what it means for a partner such as Cloudflare.

Deliverable: `docs/memo.md`, written for a technically literate decision-maker (a main memo of 10–15 minutes plus technical appendices). It states the commercial thesis with evidence labels (fact, external evidence, hypothesis, plan), separates what exists from what is proposed and what is only a vision, and covers buyers, competition, build vs. buy, pricing hypotheses, a validation plan with kill signals, prioritised gaps and a roadmap gated on validation. It leaves a placeholder for the demo video (#8).
