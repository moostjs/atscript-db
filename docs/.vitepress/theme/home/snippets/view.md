```atscript:no-line-numbers
@db.view 'city_sales'
@db.view.for Order
@db.view.joins Customer, `Customer.id = Order.customerId`
@db.view.filter `Order.status = 'paid'`
export interface CitySales {
  city: Customer.city

  @db.agg.count
  orders: number.int

  @db.agg.sum 'total'
  revenue: number
}
```
