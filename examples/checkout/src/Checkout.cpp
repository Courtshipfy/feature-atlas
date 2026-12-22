#include "Cart.h"

#include <iostream>

int main()
{
	Cart cart;
	cart.Add("KEYBOARD", 1, 4500);
	cart.Add("MOUSE", 2, 1500);
	cart.ApplyDiscount(10, 5000);

	std::cout << "With discount: " << cart.TotalCents() << '\n';

	cart.Remove("MOUSE", 2);
	std::cout << "After removal: " << cart.TotalCents() << '\n';
	return 0;
}
