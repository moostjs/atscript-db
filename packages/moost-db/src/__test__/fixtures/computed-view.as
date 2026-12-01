// A computed view column must not outlive a hidden operand (computed-view.spec.ts).
// Since 0.1.147.

@db.table 'cv_employees'
export interface CvEmployee {
    @meta.id
    id: number
    name: string
    salary: number
    bonus?: number
}

@db.view 'cv_pay'
@db.view.for CvEmployee
export interface CvPay {
    id: CvEmployee.id
    name: CvEmployee.name
    salary: CvEmployee.salary
    bonus?: CvEmployee.bonus

    @db.compute `salary * 1`
    salaryBand: number

    @db.compute `coalesce(bonus, 0) + salaryBand`
    total: number
}

// A computed column over a write-only operand (plan risk: readOnly AND writeOnly in /meta)
@db.table 'cv_secrets'
export interface CvSecret {
    @meta.id
    id: number

    @db.writeOnly
    pin: number
}

@db.view 'cv_secret_view'
@db.view.for CvSecret
export interface CvSecretView {
    id: CvSecret.id
    pin: CvSecret.pin

    @db.compute `pin * 2`
    doubled: number
}
