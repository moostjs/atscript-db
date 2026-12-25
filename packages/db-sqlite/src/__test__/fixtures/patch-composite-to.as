// Fixture for patch-composite-to.spec.ts.
@db.table 'pc_lines'
export interface PcLine {
    @meta.id
    orderId: number

    @meta.id
    lineNo: number

    note: string
}

@db.table 'pc_shipments'
@db.depth.limit 1
export interface PcShipment {
    @meta.id
    id: number

    @db.rel.FK 'line'
    orderId: PcLine.orderId

    @db.rel.FK 'line'
    lineNo: PcLine.lineNo

    @db.rel.to 'line'
    line?: PcLine
}
