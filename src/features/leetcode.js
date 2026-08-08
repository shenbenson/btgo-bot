import { discordApi } from '../lib/discord.js';
import { difficultyColor } from '../lib/colors.js';

const GRAPHQL_URL = 'https://leetcode.com/graphql';

const DAILY_QUERY = `
  query questionOfToday {
    activeDailyCodingChallengeQuestion {
      date
      link
      question {
        frontendQuestionId: questionFrontendId
        title
        difficulty
        acRate
      }
    }
  }
`;

export async function getDailyChallenge() {
  const res = await fetch(GRAPHQL_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      // LeetCode requires a referer to serve the GraphQL endpoint
      Referer: 'https://leetcode.com',
    },
    body: JSON.stringify({ query: DAILY_QUERY }),
  });

  if (!res.ok) throw new Error(`LeetCode API failed: ${res.status}`);

  const { data } = await res.json();
  const challenge = data?.activeDailyCodingChallengeQuestion;
  if (!challenge) throw new Error('No daily challenge in response');
  return challenge;
}

export function buildThreadName(challenge) {
  const { question, date } = challenge;
  // Discord thread names max out at 100 chars; trim the title if needed
  const base = `📅 ${date} · ${question.frontendQuestionId}. ${question.title}`;
  return base.length > 100 ? base.slice(0, 97) + '…' : base;
}

function difficultyEmoji(difficulty) {
  return { Easy: '🟢', Medium: '🟡', Hard: '🔴' }[difficulty] ?? '⚪';
}

// The accent bar carries the difficulty, so the emoji is kept alongside the word rather than
// standing in for it — the bar is unreadable to a colour-blind reader on its own.
export function buildChallengeEmbed(challenge) {
  const { question, link, date } = challenge;
  // `Number(null)` is 0, which would print a real-looking 0.0% for a missing rate.
  const acRate = question.acRate == null ? NaN : Number(question.acRate);
  const diffEmoji = difficultyEmoji(question.difficulty);

  return {
    author: { name: `📅 LeetCode Daily — ${date}` },
    title: `${question.frontendQuestionId}. ${question.title}`,
    url: `https://leetcode.com${link}`,
    color: difficultyColor(question.difficulty),
    fields: [
      {
        name: 'Difficulty',
        value: `${diffEmoji} **${question.difficulty}**`,
        inline: true,
      },
      {
        name: 'Acceptance',
        value: Number.isFinite(acRate) ? `**${acRate.toFixed(1)}%**` : '—',
        inline: true,
      },
    ],
    footer: { text: 'leetcode.com' },
  };
}

// The full message payload. The embed carries the detail, but `content` is not redundant: mobile
// push notifications and the channel-list preview render `content` and ignore embeds, so an
// embed-only post arrives as an empty ping. It stays short because the thread *name* already
// spells out the date, number and title everywhere `content` would be previewed — repeating them
// here just prints the same line twice. So it carries only what the name omits: the difficulty,
// and the URL, which stays copy-pasteable and searchable in-channel — in angle brackets so
// Discord does not stack a link preview under the embed.
export function buildChallengeMessage(challenge) {
  const { question, link } = challenge;
  return {
    content: `${difficultyEmoji(question.difficulty)} **${question.difficulty}** · <https://leetcode.com${link}>`,
    embeds: [buildChallengeEmbed(challenge)],
  };
}

export async function postDailyChallenge(env) {
  const challenge = await getDailyChallenge();
  if (await threadExistsForDate(env, challenge.date)) return;
  await createChallengeThread(
    env,
    env.DISCORD_LEETCODE_CHANNEL_ID,
    buildThreadName(challenge),
    buildChallengeMessage(challenge),
  );
}

// Checks active threads in the channel for one already named with this date.
export async function threadExistsForDate(env, date) {
  const data = await discordApi(
    `/guilds/${env.DISCORD_LEETCODE_GUILD_ID}/threads/active`,
    {},
    env.DISCORD_BOT_TOKEN,
  );
  return data.threads.some(
    (t) => t.parent_id === env.DISCORD_LEETCODE_CHANNEL_ID && t.name.includes(date),
  );
}

// `message` is a Discord message payload (`{ embeds }`, `{ content }`, or both), not a
// string — the two branches below hand it to endpoints that take the same shape in
// different places, so passing it through whole keeps them from drifting apart.
export async function createChallengeThread(env, channelId, name, message) {
  const channel = await discordApi(`/channels/${channelId}`, {}, env.DISCORD_BOT_TOKEN);

  if (channel.type === 15) {
    // Forum channel — create post with initial message in one call
    await discordApi(
      `/channels/${channelId}/threads`,
      { method: 'POST', body: JSON.stringify({ name, message }) },
      env.DISCORD_BOT_TOKEN,
    );
  } else {
    // Text channel — create thread then post message
    const thread = await discordApi(
      `/channels/${channelId}/threads`,
      {
        method: 'POST',
        body: JSON.stringify({ name, type: 11, auto_archive_duration: 1440 }),
      },
      env.DISCORD_BOT_TOKEN,
    );
    await discordApi(
      `/channels/${thread.id}/messages`,
      { method: 'POST', body: JSON.stringify(message) },
      env.DISCORD_BOT_TOKEN,
    );
  }
}

