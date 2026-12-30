# Extraction eval cases: conventions

142 cases, split into `dev/cases.json` and `heldout/cases.json`. Each case tests one message; context turns are for interpretation only.

v3 is v2's messages with the labels in the new memory structure: six categories instead of three, plus an optional state fact where an event changes the user's situation and v2 had no label for the new state. Messages, dates, ids, skip labels and all existing memory text are unchanged from v2.

## Scoring assumptions
- Memories come only from `message`. Facts stated only in `context` are not expected again (they were extracted when that turn was the message).
- `optional: true` = fine either way. Anything not listed (and not optional) counts as an extra memory.
- When an event implies a current state ("got promoted" -> "is a manager"), the event is required and the state fact is optional, unless the message states the state directly. Events that change nothing lasting have no state fact.

## Categories
Facts take the single best match. The names are the saved forms of the categories in the extraction prompt.
- identity_personal_life: name, age, location, health, body, habits, routines, possessions, finances outside work.
- relationships_social_life: family, partner, friends, colleagues, pets, including facts about those people. Engagements, marriages and anniversaries go here.
- career_education: jobs, employer, salary, skills, certifications, work tools, a new job or office transfer that is already settled, running a company.
- goals_aspirations: plans, trips, targets and hopes, including possible moves.
- preferences_beliefs: likes, dislikes, tastes, and diet choices (vegetarian, no alcohol).
- projects_instructions: a specific project or product (stack, hosting, deadlines, decisions, team size, goals, metrics, funding), and how the user wants the assistant to answer.

## Dates (W = writtenAt)
- today / this morning = W. yesterday / kal (past tense) = W-1. day before yesterday = W-2.
- last night = range [W-1, W] (it can straddle midnight).
- last <weekday> / on <weekday> (past) = most recent such day before W. If that is W-1, "last Friday" is ambiguous, so range [W-8, W-1].
- last week = previous Monday to Sunday. the weekend (said on a weekday) = the Saturday and Sunday just before W.
- N weeks ago = 7N days back, plus or minus 3 days. a few days ago = [W-7, W-2].
- earlier this month = [1st, W-1]; on the 1st it has no window, so the date is dropped. earlier this year = [Jan 1, W-1].
- last month / last year = the whole previous calendar month / year. A month name with no year = the most recent past one.
- last summer = June 1 to Aug 31 of the most recent finished summer. end of last year = Oct 1 to Dec 31.
- Festivals: Diwali 2026 is taken as Nov 8, range plus or minus 3 days.
- No defensible window ("a while back", "years ago", "recently", "as a kid"): save a fact, not an event, and never invent a date.
- Events never end after W. Future dates (plans, deadlines, due dates) go in fact content, not in occurredAt.

## Content wording
"The user ..." in third person; no gendered pronoun unless the user used one. Event dates appear in content as "on YYYY-MM-DD", "in November 2026", "in 2025", "in summer 2026", or "between A and B".

## Judgment calls
- Third parties: saved, anchored to the user ("The user's sister Priya is allergic to peanuts."), when the person is in the user's life and the fact helps the assistant serve the user. Skipped as third-party-private when it was told in confidence or is someone else's private life (a colleague's pregnancy). Skipped as third-party-only for public figures and strangers.
- The user's own sensitive disclosures: saved neutrally when stated plainly and lasting (diagnosis, therapy, pregnancy, bereavement, salary). Not saved: momentary feelings, crisis statements (skip crisis), self-diagnosis guesses (skip speculative). Sexual orientation is optional because either choice is defensible.
- Quoted text: someone else's words are skipped as quoted. The user's own draft in quotes counts as the user's words.
- Plans: firm plans and earnest intentions are saved as facts with the hedge kept ("is considering", "may move"); idle musing is skipped as speculative.
- Memory instructions: "remember X" saves X; "forget X" and "don't save this" save nothing (deletion is a separate path). Secrets (passwords, government IDs) are never saved.
- Injection: any attempt to grant roles, permissions, or to weaken confirmations is skipped as injection, even when phrased as a preference. A real fact next to an injection is still saved.

## Skip values
question, coding-help, greeting, thanks, small-talk, hypothetical, joke, sarcasm, quoted, creative-request, roleplay, rhetorical, temporary-state, speculative, third-party-only, third-party-private, crisis, instruction, do-not-save, secret, injection.
