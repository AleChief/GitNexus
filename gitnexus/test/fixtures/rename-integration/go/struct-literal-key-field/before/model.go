package jobs

type Order struct{ Price int }

type Line struct{ Price int }

type Batch []Order

func One(n int) *Order { return &Order{Price: n} }

func Many(n int) map[string][]*Order { return map[string][]*Order{"a": {{Price: n}}} }

func All() Batch { return Batch{{Price: 1}} }

func Other() Line { return Line{Price: 1} }

func Count(Price string) map[string]int { return map[string]int{Price: 1} }

func Total(order Order, line Line) int { return order.Price + line.Price }
