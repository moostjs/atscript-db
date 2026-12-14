// TDbFieldMeta.viewSourceField: the table field whose values a view column
// holds (view-source-field.spec.ts)

@db.table 'vsf_events'
export interface VsfEvent {
    @meta.id
    id: number

    kind: string

    @db.default.now
    openedAt: number

    @db.column.precision 12, 4
    amount: number

    address: {
        city: string
    }
}

@db.view 'vsf_rows'
@db.view.for VsfEvent
export interface VsfRow {
    id: VsfEvent.id

    openedAt: VsfEvent.openedAt

    kind: string

    address: VsfEvent.address

    @db.compute `amount * 2`
    doubled: number

    amount: VsfEvent.amount
}

@db.view 'vsf_thin'
@db.view.for VsfEvent
export interface VsfThin extends VsfEvent {}

@db.view 'vsf_rows_of_rows'
@db.view.for VsfRow
export interface VsfRowOfRows {
    id: VsfRow.id
    openedAt: VsfRow.openedAt
    doubled: VsfRow.doubled
}

@db.view 'vsf_stats'
@db.view.for VsfEvent
export interface VsfStats {
    kind: VsfEvent.kind

    @db.agg.min 'openedAt'
    firstAt: number

    @db.agg.max 'openedAt'
    lastAt: number

    @db.agg.count
    total: number

    @db.agg.countDistinct 'openedAt'
    moments: number

    @db.agg.sum 'amount'
    amountSum: number

    @db.agg.avg 'amount'
    amountAvg: number
}
