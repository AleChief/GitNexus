package shop

type Order struct {
	Cost int
}

type Line struct {
	Price int
}

func NewOrder(price int) *Order { return &Order{Cost: price} }

func Total(order Order, line Line) int { return order.Cost + line.Price }
