package shop

type Order struct {
	Price int
}

type Line struct {
	Price int
}

func NewOrder(price int) *Order { return &Order{Price: price} }

func Total(order Order, line Line) int { return order.Price + line.Price }
