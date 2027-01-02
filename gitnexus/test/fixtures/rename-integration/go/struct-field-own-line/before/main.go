package main

import "example.com/shop/shop"

func main() {
	order := shop.NewOrder(2)
	order.Price++
	println(shop.Total(*order, shop.Line{}))
}
