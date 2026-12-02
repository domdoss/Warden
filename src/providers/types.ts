/**
 * Shared types and interface for OAuth providers (Google, Microsoft).
 * Each provider implements calendar and email operations via REST APIs.
 */

export interface CalendarEvent {
  providerEventId?: string;
  title: string;
  description?: string;
  startTime: string; // ISO
  endTime: string; // ISO
  allDay: boolean;
  location?: string;
  icalUid?: string;
}

export interface Email {
  id: string;
  from: string;
  to: string[];
  subject: string;
  body: string;
  date: string; // ISO
  folder: string;
  isRead: boolean;
  snippet?: string; // Preview text (first ~100 chars of body)
  // `id` is the provider's attachment handle (Gmail attachmentId) — needed to
  // download the file. IMAP/password accounts don't populate attachments yet.
  attachments?: Array<{ id?: string; filename: string; size: number; contentType: string }>;
}

export type OAuthTokens = {
  accessToken: string;
  refreshToken: string;
  expiresIn: number;
  email: string;
};

export type RefreshedToken = {
  accessToken: string;
  expiresIn: number;
};

export interface ProviderCalendar {
  id: string;          // provider's calendar ID (e.g. "primary", "work@group.calendar.google.com")
  name: string;        // display name (e.g. "Work", "Birthdays")
  primary?: boolean;
  color?: string;
}

export interface OAuthProvider {
  // Auth
  getAuthUrl(state: string, scopes: string[]): string;
  exchangeCode(code: string): Promise<OAuthTokens>;
  refreshAccessToken(refreshToken: string): Promise<RefreshedToken>;

  // Calendar
  listCalendars(token: string): Promise<ProviderCalendar[]>;
  fetchEvents(
    token: string,
    startDate: string,
    endDate: string,
    calendarId?: string,
  ): Promise<CalendarEvent[]>;
  createEvent(token: string, event: CalendarEvent, calendarId?: string): Promise<string>;
  updateEvent(
    token: string,
    providerEventId: string,
    event: CalendarEvent,
    calendarId?: string,
  ): Promise<void>;
  deleteEvent(token: string, providerEventId: string, calendarId?: string): Promise<void>;

  // Email
  fetchEmails(
    token: string,
    folder: string,
    limit: number,
    search?: string,
    previewOnly?: boolean,
  ): Promise<Email[]>;
  // The authenticated account's own email address (from the provider's
  // userinfo endpoint). Used to backfill oauth_accounts.email / the linked
  // email_accounts row when the address was never persisted at connect time —
  // without it the agent has no idea what "my email" is and invents one.
  fetchUserEmail(token: string): Promise<string>;
  getEmailById?(
    token: string,
    emailId: string,
  ): Promise<Email | null>;
  // Downloads one attachment's bytes by the handle from Email.attachments.
  downloadAttachment?(
    token: string,
    emailId: string,
    attachmentId: string,
  ): Promise<{ data: Buffer; size: number }>;
  sendEmail(
    token: string,
    to: string,
    subject: string,
    body: string,
  ): Promise<void>;
}

export type OAuthProviderType = 'google' | 'microsoft';
