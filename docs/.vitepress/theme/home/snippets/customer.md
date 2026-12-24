```atscript:no-line-numbers
@db.table 'customers'
export interface Customer {
  @meta.id
  id: number.int
  name: string
  town: string // [!code --]
  fax?: string // [!code --]
  @db.column.renamed 'town' // [!code ++]
  city: string // [!code ++]
  email?: string.email // [!code ++]
}
```
