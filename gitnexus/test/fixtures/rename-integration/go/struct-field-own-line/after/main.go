package main

import "example.com/shop/shop"

func main() {
	order := shop.NewOrder(2)
	order.Cost++
	println(shop.Total(*order, shop.Line{}))
}
