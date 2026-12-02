/**
 * Google OAuth provider: Calendar v3 + Gmail API.
 * All HTTP calls use native fetch. No external libraries.
 */
import { logger } from '../logger.js';
import type {
  OAuthProvider,
  OAuthTokens,
  RefreshedToken,
  CalendarEvent,
  Email,
  ProviderCalendar,
} from './types.js';

const GOOGLE_AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const CALENDAR_BASE = 'https://www.googleapis.com/calendar/v3';
const GMAIL_BASE = 'https://gmail.googleapis.com/gmail/v1/users/me';

interface GoogleProviderConfig {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
}

export class GoogleProvider implements OAuthProvider {
  private clientId: string;
  private clientSecret: string;
  private redirectUri: string;

  constructor(config?: GoogleProviderConfig) {
    this.clientId = config?.clientId ?? '';
    this.clientSecret = config?.clientSecret ?? '';
    this.redirectUri = config?.redirectUri ?? '';
  }

  // ── Auth ──────────────────────────────────────────────────────────

  getAuthUrl(state: string, scopes: string[]): string {
    const params = new URLSearchParams({
      client_id: this.clientId,
      redirect_uri: this.redirectUri,
      response_type: 'code',
      scope: scopes.join(' '),
      state,
      access_type: 'offline',
      prompt: 'consent',
    });
    return `${GOOGLE_AUTH_URL}?${params.toString()}`;
  }

  async exchangeCode(code: string): Promise<OAuthTokens> {
    const res = await fetch(GOOGLE_TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        code,
        client_id: this.clientId,
        client_secret: this.clientSecret,
        redirect_uri: this.redirectUri,
        grant_type: 'authorization_code',
      }),
    });

    if (!res.ok) {
      const text = await res.text();
      throw new Error(
        `Google token exchange failed (${res.status}): ${text}`,
      );
    }

    const data = (await res.json()) as {
      access_token: string;
      refresh_token: string;
      expires_in: number;
    };

    // Fetch the user's email from the userinfo endpoint
    const email = await this.fetchUserEmail(data.access_token);

    return {
      accessToken: data.access_token,
      refreshToken: data.refresh_token,
      expiresIn: data.expires_in,
      email,
    };
  }

  async refreshAccessToken(refreshToken: string): Promise<RefreshedToken> {
    const res = await fetch(GOOGLE_TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        refresh_token: refreshToken,
        client_id: this.clientId,
        client_secret: this.clientSecret,
        grant_type: 'refresh_token',
      }),
    });

    if (!res.ok) {
      const text = await res.text();
      throw new Error(
        `Google token refresh failed (${res.status}): ${text}`,
      );
    }

    const data = (await res.json()) as {
      access_token: string;
      expires_in: number;
    };

    return {
      accessToken: data.access_token,
      expiresIn: data.expires_in,
    };
  }

  // ── Calendar ──────────────────────────────────────────────────────

  async listCalendars(token: string): Promise<ProviderCalendar[]> {
    const res = await fetch(
      `${CALENDAR_BASE}/users/me/calendarList`,
      { headers: { Authorization: `Bearer ${token}` } },
    );
    if (!res.ok) {
      const text = await res.text();
      throw new Error(`Google listCalendars failed (${res.status}): ${text}`);
    }
    const data = (await res.json()) as {
      items?: Array<{ id: string; summary?: string; primary?: boolean; backgroundColor?: string }>;
    };
    return (data.items ?? []).map((c) => ({
      id: c.id,
      name: c.summary ?? c.id,
      primary: c.primary,
      color: c.backgroundColor,
    }));
  }

  async fetchEvents(
    token: string,
    startDate: string,
    endDate: string,
    calendarId?: string,
  ): Promise<CalendarEvent[]> {
    const calId = encodeURIComponent(calendarId || 'primary');
    const params = new URLSearchParams({
      timeMin: startDate,
      timeMax: endDate,
      singleEvents: 'true',
      orderBy: 'startTime',
    });

    const res = await fetch(
      `${CALENDAR_BASE}/calendars/${calId}/events?${params.toString()}`,
      { headers: { Authorization: `Bearer ${token}` } },
    );

    if (!res.ok) {
      const text = await res.text();
      throw new Error(
        `Google fetchEvents failed (${res.status}): ${text}`,
      );
    }

    const data = (await res.json()) as {
      items?: Array<{
        id: string;
        summary?: string;
        description?: string;
        start?: { dateTime?: string; date?: string };
        end?: { dateTime?: string; date?: string };
        location?: string;
        iCalUID?: string;
      }>;
    };

    return (data.items ?? []).map((item) => {
      const allDay = !item.start?.dateTime;
      return {
        providerEventId: item.id,
        title: item.summary ?? '(No title)',
        description: item.description,
        startTime: item.start?.dateTime ?? item.start?.date ?? '',
        endTime: item.end?.dateTime ?? item.end?.date ?? '',
        allDay,
        location: item.location,
        icalUid: item.iCalUID,
      };
    });
  }

  async createEvent(token: string, event: CalendarEvent, calendarId?: string): Promise<string> {
    const calId = encodeURIComponent(calendarId || 'primary');
    const body = this.calendarEventToGoogleBody(event);

    const res = await fetch(
      `${CALENDAR_BASE}/calendars/${calId}/events`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
      },
    );

    if (!res.ok) {
      const text = await res.text();
      throw new Error(
        `Google createEvent failed (${res.status}): ${text}`,
      );
    }

    const data = (await res.json()) as { id: string };
    return data.id;
  }

  async updateEvent(
    token: string,
    providerEventId: string,
    event: CalendarEvent,
    calendarId?: string,
  ): Promise<void> {
    const calId = encodeURIComponent(calendarId || 'primary');
    const body = this.calendarEventToGoogleBody(event);

    const res = await fetch(
      `${CALENDAR_BASE}/calendars/${calId}/events/${encodeURIComponent(providerEventId)}`,
      {
        method: 'PUT',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
      },
    );

    if (!res.ok) {
      const text = await res.text();
      throw new Error(
        `Google updateEvent failed (${res.status}): ${text}`,
      );
    }
  }

  async deleteEvent(
    token: string,
    providerEventId: string,
    calendarId?: string,
  ): Promise<void> {
    const calId = encodeURIComponent(calendarId || 'primary');
    const res = await fetch(
      `${CALENDAR_BASE}/calendars/${calId}/events/${encodeURIComponent(providerEventId)}`,
      {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${token}` },
      },
    );

    if (!res.ok) {
      const text = await res.text();
      throw new Error(
        `Google deleteEvent failed (${res.status}): ${text}`,
      );
    }
  }

  // ── Email (Gmail API) ────────────────────────────────────────────

  async fetchEmails(
    token: string,
    folder: string,
    limit: number,
    search?: string,
    previewOnly?: boolean,
  ): Promise<Email[]> {
    const labelId = this.folderToLabel(folder);
    const maxResultsPerPage = Math.min(limit, 500); // Gmail API max is 500

    // Fetch all message IDs (handles pagination)
    const messageIds: string[] = [];
    let pageToken: string | undefined;

    do {
      const params = new URLSearchParams({
        maxResults: String(Math.min(maxResultsPerPage - messageIds.length, 500)),
        labelIds: labelId,
      });
      if (search) {
        params.set('q', search);
      }
      if (pageToken) {
        params.set('pageToken', pageToken);
      }

      const listRes = await fetch(
        `${GMAIL_BASE}/messages?${params.toString()}`,
        { headers: { Authorization: `Bearer ${token}` } },
      );

      if (!listRes.ok) {
        const text = await listRes.text();
        throw new Error(
          `Gmail list messages failed (${listRes.status}): ${text}`,
        );
      }

      const listData = (await listRes.json()) as {
        messages?: Array<{ id: string }>;
        nextPageToken?: string;
      };

      if (listData.messages) {
        messageIds.push(...listData.messages.map(m => m.id));
      }
      pageToken = listData.nextPageToken;
    } while (pageToken && messageIds.length < limit);

    if (messageIds.length === 0) return [];

    // Fetch email details (metadata for preview, full for non-preview)
    const emails: Email[] = [];
    for (const msgId of messageIds.slice(0, limit)) {
      try {
        if (previewOnly) {
          const email = await this.fetchEmailMetadata(token, msgId, folder);
          emails.push(email);
        } else {
          const email = await this.fetchSingleEmail(token, msgId, folder);
          emails.push(email);
        }
      } catch (err) {
        logger.warn({ err, messageId: msgId }, 'Failed to fetch Gmail message');
      }
    }

    return emails;
  }

  async sendEmail(
    token: string,
    to: string,
    subject: string,
    body: string,
  ): Promise<void> {
    // Build RFC 2822 message
    const messageParts = [
      `To: ${to}`,
      `Subject: ${subject}`,
      'Content-Type: text/plain; charset=utf-8',
      '',
      body,
    ];
    const rawMessage = messageParts.join('\r\n');

    // base64url encode
    const encoded = Buffer.from(rawMessage)
      .toString('base64')
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/, '');

    const res = await fetch(`${GMAIL_BASE}/messages/send`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ raw: encoded }),
    });

    if (!res.ok) {
      const text = await res.text();
      throw new Error(
        `Gmail sendEmail failed (${res.status}): ${text}`,
      );
    }
  }

  async getEmailById(
    token: string,
    emailId: string,
  ): Promise<Email | null> {
    try {
      return await this.fetchSingleEmail(token, emailId, 'INBOX');
    } catch (err) {
      logger.warn({ err, emailId }, 'Failed to fetch Gmail message by ID');
      return null;
    }
  }

  // ── Private helpers ───────────────────────────────────────────────

  async fetchUserEmail(accessToken: string): Promise<string> {
    // The granted scopes are calendar + gmail.readonly + gmail.send — NOT
    // userinfo/email. oauth2/v2/userinfo therefore returns 403/empty even with
    // a perfectly valid token, which is why the account address never persisted
    // and the agent invented one (dominic@doms-laptop.local). Gmail's own
    // profile endpoint uses the gmail scope we DO have and returns the address.
    // Try Gmail first, then fall back to userinfo for tokens that carry it.
    try {
      const prof = await fetch(`${GMAIL_BASE}/profile`, {
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      if (prof.ok) {
        const d = (await prof.json()) as { emailAddress?: string };
        if (d.emailAddress) return d.emailAddress;
      } else {
        logger.warn({ status: prof.status }, 'Gmail profile returned no emailAddress');
      }
    } catch (err) {
      logger.warn({ err }, 'Gmail profile request failed');
    }
    try {
      const res = await fetch(
        'https://www.googleapis.com/oauth2/v2/userinfo',
        { headers: { Authorization: `Bearer ${accessToken}` } },
      );
      if (!res.ok) {
        logger.warn({ status: res.status }, 'Failed to fetch Google user email (userinfo), returning empty');
        return '';
      }
      const data = (await res.json()) as { email?: string };
      return data.email ?? '';
    } catch (err) {
      logger.warn({ err }, 'Failed to fetch Google user email, returning empty');
      return '';
    }
  }

  private calendarEventToGoogleBody(event: CalendarEvent): Record<string, unknown> {
    const body: Record<string, unknown> = {
      summary: event.title,
      description: event.description,
      location: event.location,
    };

    if (event.allDay) {
      // Google all-day events use date (YYYY-MM-DD) not dateTime
      body.start = { date: event.startTime.slice(0, 10) };
      body.end = { date: event.endTime.slice(0, 10) };
    } else {
      body.start = { dateTime: event.startTime };
      body.end = { dateTime: event.endTime };
    }

    return body;
  }

  private async fetchSingleEmail(
    token: string,
    messageId: string,
    folder: string,
  ): Promise<Email> {
    const res = await fetch(
      `${GMAIL_BASE}/messages/${messageId}?format=full`,
      { headers: { Authorization: `Bearer ${token}` } },
    );

    if (!res.ok) {
      const text = await res.text();
      throw new Error(
        `Gmail fetch message ${messageId} failed (${res.status}): ${text}`,
      );
    }

    const msg = (await res.json()) as {
      id: string;
      labelIds?: string[];
      payload?: {
        headers?: Array<{ name: string; value: string }>;
        body?: { data?: string };
        parts?: Array<{
          mimeType?: string;
          filename?: string;
          body?: { data?: string; size?: number; attachmentId?: string };
          parts?: unknown[];
        }>;
      };
    };

    const headers = msg.payload?.headers ?? [];
    const getHeader = (name: string) =>
      headers.find((h) => h.name.toLowerCase() === name.toLowerCase())?.value ?? '';

    const from = getHeader('From');
    const toRaw = getHeader('To');
    const subject = getHeader('Subject');
    const date = getHeader('Date');

    // Parse To into array (handles "a@b.com, c@d.com" format)
    const toList = toRaw
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);

    // Decode body: recursively walk multipart structure. Prefer text/plain;
    // fall back to text/html stripped to plain text. Gmail's API already
    // resolves transfer encodings (base64/quoted-printable) and hands back
    // base64url-encoded bytes of the decoded part, so decodeBase64Url is the
    // only decoding needed. Without the recursive walk, nested multiparts
    // (multipart/related → multipart/alternative) return an empty body.
    const bodyText = this.extractEmailBody(msg.payload);

    const isRead = !(msg.labelIds ?? []).includes('UNREAD');

    return {
      id: msg.id,
      from,
      to: toList,
      subject,
      body: bodyText,
      date: date ? new Date(date).toISOString() : '',
      folder,
      isRead,
      attachments: this.collectAttachments(msg.payload),
    };
  }

  private async fetchEmailMetadata(
    token: string,
    messageId: string,
    folder: string,
  ): Promise<Email> {
    // Fetch only metadata (no body) - much faster
    const res = await fetch(
      `${GMAIL_BASE}/messages/${messageId}?format=metadata&metadataHeaders=From&metadataHeaders=To&metadataHeaders=Subject&metadataHeaders=Date`,
      { headers: { Authorization: `Bearer ${token}` } },
    );

    if (!res.ok) {
      const text = await res.text();
      throw new Error(
        `Gmail fetch metadata ${messageId} failed (${res.status}): ${text}`,
      );
    }

    const msg = (await res.json()) as {
      id: string;
      labelIds?: string[];
      payload?: {
        headers?: Array<{ name: string; value: string }>;
      };
      snippet?: string;
    };

    const headers = msg.payload?.headers ?? [];
    const getHeader = (name: string) =>
      headers.find((h) => h.name.toLowerCase() === name.toLowerCase())?.value ?? '';

    const from = getHeader('From');
    const toRaw = getHeader('To');
    const subject = getHeader('Subject');
    const date = getHeader('Date');

    // Parse To into array
    const toList = toRaw
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);

    const isRead = !(msg.labelIds ?? []).includes('UNREAD');

    return {
      id: msg.id,
      from,
      to: toList,
      subject,
      body: msg.snippet ?? '', // Gmail provides a snippet
      date: date ? new Date(date).toISOString() : '',
      folder,
      isRead,
      snippet: msg.snippet ?? '',
    };
  }

  private decodeBase64Url(data: string): string {
    // Gmail uses base64url encoding (RFC 4648 section 5)
    const base64 = data.replace(/-/g, '+').replace(/_/g, '/');
    return Buffer.from(base64, 'base64').toString('utf-8');
  }

  /**
   * Recursively extract a readable body from a Gmail message payload.
   * Prefers text/plain; falls back to text/html converted to plain text.
   * Walks nested multipart structures (multipart/alternative, /related, /mixed).
   */
  private extractEmailBody(payload: any): string {
    if (!payload) return '';
    // Non-multipart: a single body part.
    if (payload.body?.data) {
      const text = this.decodeBase64Url(payload.body.data);
      return payload.mimeType === 'text/html' ? this.htmlToText(text) : text;
    }
    const parts: any[] = payload.parts ?? [];
    const plain = this.findPartData(parts, 'text/plain');
    if (plain) return this.decodeBase64Url(plain);
    const html = this.findPartData(parts, 'text/html');
    if (html) return this.htmlToText(this.decodeBase64Url(html));
    return '';
  }

  /** Depth-first search for a part's base64url body data by mimeType. */
  private findPartData(parts: any[], mime: string): string | null {
    for (const p of parts) {
      if (p.mimeType === mime && p.body?.data) return p.body.data;
      if (p.parts) {
        const nested = this.findPartData(p.parts, mime);
        if (nested) return nested;
      }
    }
    return null;
  }

  /** Depth-first walk of the multipart tree collecting real attachments:
   *  every part Gmail tags with a filename (PDFs, images, office docs —
   *  inline or not). Nested multiparts (related/alternative) are traversed;
   *  parts without a filename are body parts, not attachments. */
  private collectAttachments(payload: any): Array<{ id?: string; filename: string; size: number; contentType: string }> {
    if (!payload) return [];
    const out: Array<{ id?: string; filename: string; size: number; contentType: string }> = [];
    const walk = (parts: any[]) => {
      for (const p of parts) {
        if (p.filename && p.body?.size != null) {
          out.push({
            id: p.body.attachmentId,
            filename: p.filename,
            size: p.body.size,
            contentType: p.mimeType ?? 'application/octet-stream',
          });
        }
        if (p.parts) walk(p.parts);
      }
    };
    walk(payload.parts ?? []);
    return out;
  }

  async downloadAttachment(
    token: string,
    emailId: string,
    attachmentId: string,
  ): Promise<{ data: Buffer; size: number }> {
    const res = await fetch(
      `${GMAIL_BASE}/messages/${emailId}/attachments/${attachmentId}`,
      { headers: { Authorization: `Bearer ${token}` } },
    );
    if (!res.ok) {
      const text = await res.text();
      throw new Error(
        `Gmail download attachment failed (${res.status}): ${text}`,
      );
    }
    // { data: base64url, size } — same encoding as message part bodies.
    const att = (await res.json()) as { data: string; size: number };
    const base64 = att.data.replace(/-/g, '+').replace(/_/g, '/');
    return { data: Buffer.from(base64, 'base64'), size: att.size };
  }

  /** Minimal HTML → plain text: drop tags + styles/scripts, decode entities,
   *  collapse whitespace. Good enough for digest/preview display. */
  private htmlToText(html: string): string {
    return html
      .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, '')
      .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, '')
      .replace(/<head[^>]*>[\s\S]*?<\/head>/gi, '')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/p>/gi, '\n\n')
      .replace(/<\/div>/gi, '\n')
      .replace(/<[^>]+>/g, '')
      .replace(/&nbsp;/g, ' ')
      .replace(/&amp;/g, '&')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/\r\n/g, '\n')
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }

  private folderToLabel(folder: string): string {
    const map: Record<string, string> = {
      inbox: 'INBOX',
      sent: 'SENT',
      drafts: 'DRAFT',
      trash: 'TRASH',
      spam: 'SPAM',
      starred: 'STARRED',
    };
    return map[folder.toLowerCase()] ?? 'INBOX';
  }
}
