export interface QueryControlsDto {
    @expect.max 9007199254740991
    $skip?: number.int.positive
    @expect.max 9007199254740991
    $limit?: number.int.positive
    $count?: boolean
    $sort?: SortControlDto
    $nulls?: NullsControlDto
    $select?: SelectControlDto | string[]
    $search?: string
    $index?: string
    $fuzzy?: string
    $vector?: string
    $threshold?: string
    $rank?: boolean
    $snippet?: string
    $with?: WithRelationDto[]
    $actions?: boolean
}

export interface PagesControlsDto {
    @expect.pattern "^\d+$", "u", "Expected positive number"
    $page?: string
    @expect.pattern "^\d+$", "u", "Expected positive number"
    $size?: string
    $sort?: SortControlDto
    $nulls?: NullsControlDto
    $select?: SelectControlDto | string[]
    $search?: string
    $index?: string
    $fuzzy?: string
    $vector?: string
    $threshold?: string
    $rank?: boolean
    $snippet?: string
    $with?: WithRelationDto[]
    $actions?: boolean
}

export interface GetOneControlsDto {
    $select?: SelectControlDto | string[]
    $with?: WithRelationDto[]
    $actions?: boolean
}

// `/geo` (validated like `/query`). `$center` / `$maxDistance` /
// `$minDistance` are parsed by the handler first (distances arrive as numbers).
// Property order is the `crud.geo` control list order.
export interface GeoControlsDto {
    $center?: string | string[] | number[]
    $maxDistance?: number
    $minDistance?: number
    $index?: string
    $select?: SelectControlDto | string[]
    @expect.max 9007199254740991
    $skip?: number.int.positive
    @expect.max 9007199254740991
    $limit?: number.int.positive
    @expect.pattern "^\d+$", "u", "Expected positive number"
    $page?: string
    @expect.pattern "^\d+$", "u", "Expected positive number"
    $size?: string
    $with?: WithRelationDto[]
    $actions?: boolean
}

interface WithRelationDto {
    name: string
    filter?: WithFilterDto
    controls?: WithRelationControlsDto
    insights?: WithFilterDto
}

interface WithRelationControlsDto {
    @expect.max 9007199254740991
    $skip?: number.int.positive
    @expect.max 9007199254740991
    $limit?: number.int.positive
    $sort?: SortControlDto
    $nulls?: NullsControlDto
    $select?: SelectControlDto | string[]
    $with?: WithRelationDto[]
}

interface WithFilterDto {
    [*]: string | number | boolean | null | WithFilterDto | WithFilterDto[] | (string | number | boolean | null)[]
}

interface SortControlDto {
    [*]: 1 | -1
}

// NULL placement per `$sort` / `$rowOrder` key (URL suffix `$sort=-amount:last`)
interface NullsControlDto {
    [*]: 'first' | 'last'
}

interface SelectControlDto {
    [*]: 1 | 0
}
