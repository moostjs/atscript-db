@db.table "analytics_events"
@db.space "analytics"
export interface AnalyticsEvent {
  @meta.id
  id: string

  name: string
}

@db.table "app_users_default_space"
export interface DefaultSpaceUser {
  @meta.id
  id: string
}

// Thin views over a `@db.space` table: `extends` brings the table's fields
// with their annotations, never its interface-level ones — a view names its
// own space.
@db.view "analytics_event_rows"
@db.view.for AnalyticsEvent
export interface AnalyticsEventRow extends AnalyticsEvent {}

@db.view "analytics_event_rows_spaced"
@db.view.for AnalyticsEvent
@db.space "analytics"
export interface SpacedEventRow extends AnalyticsEvent {}
